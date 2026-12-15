// 依存パッケージなしの Web Push 送信（Node.js 組み込みの crypto だけを使用）
//   - 暗号化: RFC 8291 (Message Encryption for Web Push) / RFC 8188 (aes128gcm)
//   - 認証:   RFC 8292 (VAPID)
import crypto from 'node:crypto';

export const b64u = {
  encode: (buf) => Buffer.from(buf).toString('base64url'),
  decode: (str) => Buffer.from(String(str).trim(), 'base64url'),
};

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// HKDF (RFC 5869) の Extract → Expand。ここで必要な長さは32バイト以下なので1ブロックで足りる
function hkdf(salt, ikm, info, length) {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

/** VAPID の秘密鍵（base64url の d, 32バイト）から公開鍵（非圧縮65バイト）を求める */
export function publicKeyFromPrivate(privateKeyB64u) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(b64u.decode(privateKeyB64u));
  return ecdh.getPublicKey(); // 0x04 || X || Y
}

function vapidKeyObject(privateKeyB64u, publicKey) {
  return crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC', crv: 'P-256',
      d: b64u.encode(b64u.decode(privateKeyB64u)),
      x: b64u.encode(publicKey.subarray(1, 33)),
      y: b64u.encode(publicKey.subarray(33, 65)),
    },
  });
}

/** VAPID の Authorization ヘッダー値を作る */
export function vapidAuthorization(endpoint, { privateKey, publicKey, subject, expiresInSec = 12 * 3600 }) {
  const pub = publicKey ? b64u.decode(publicKey) : publicKeyFromPrivate(privateKey);
  const header = b64u.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64u.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + expiresInSec,
    sub: subject,
  }));
  const unsigned = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), {
    key: vapidKeyObject(privateKey, pub),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${unsigned}.${b64u.encode(sig)}, k=${b64u.encode(pub)}`;
}

/** 通知の中身を購読者の鍵で暗号化する（aes128gcm、1レコード） */
export function encryptPayload(plaintext, { p256dh, auth }, { salt, serverKeys } = {}) {
  const uaPublic = b64u.decode(p256dh);
  const authSecret = b64u.decode(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('p256dh が正しくありません');
  if (authSecret.length < 16) throw new Error('auth が正しくありません');

  const as = serverKeys || crypto.createECDH('prime256v1');
  if (!serverKeys) as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32);

  salt = salt || crypto.randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const data = Buffer.concat([Buffer.from(plaintext, 'utf8'), Buffer.from([2])]); // 0x02 = 最後のレコード
  const rs = 4096;
  if (data.length + 16 > rs) throw new Error('通知の中身が長すぎます');

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, encrypted]);
}

/**
 * 1件の購読に通知を送る。戻り値は { status, ok, gone }。
 * gone=true は購読が無効になっている（削除してよい）という意味。
 */
export async function sendPush(subscription, payload, vapid, { ttl = 12 * 3600, urgency = 'normal', topic } = {}) {
  const body = encryptPayload(JSON.stringify(payload), subscription.keys);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Encoding': 'aes128gcm',
    TTL: String(ttl),
    Urgency: urgency,
    Authorization: vapidAuthorization(subscription.endpoint, vapid),
  };
  if (topic) headers.Topic = topic;
  const res = await fetch(subscription.endpoint, { method: 'POST', headers, body });
  const text = await res.text().catch(() => '');
  return { status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410, detail: text.slice(0, 200) };
}
