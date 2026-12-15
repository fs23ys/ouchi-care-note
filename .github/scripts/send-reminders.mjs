// GitHub Actions から毎朝実行：期限が来たタスクを、登録された端末に通知する
// 使う設定：
//   secrets.VAPID_PRIVATE_KEY … setup.html で作った秘密鍵（GitHub の Secrets に保存）
//   push-public-key.txt       … setup.html で作った公開鍵（リポジトリに置く）
import fs from 'node:fs';
import { sendPush, publicKeyFromPrivate, b64u } from './webpush.mjs';
import { todayIn, dueTasks, buildNotification, parseSubscriptions } from './reminders.mjs';

// index.html と同じ Firestore（ブラウザ用の公開キー）
const PROJECT_ID = 'home-maintenance-tracker-310b2';
const API_KEY = 'AIzaSyBHX3QC2e7f0x2Zq7PxzctKOwBL9QyHK-M';
const DOC_URL = process.env.OUCHI_DOC_URL || `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/ouchikea/main`;
const TIME_ZONE = 'Asia/Tokyo';
const SUBJECT = 'https://fs23ys.github.io/ouchi-care-note/';

const testMode = String(process.env.TEST_MODE || '').toLowerCase() === 'true';
const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();

function notice(msg) { console.log(`::notice::${msg}`); }
function fail(msg) { console.log(`::error::${msg}`); process.exitCode = 1; }

async function removeSubscription(id) {
  // フィールド名を updateMask に入れて値を送らない＝そのフィールドだけ削除
  const url = `${DOC_URL}?key=${API_KEY}&updateMask.fieldPaths=${encodeURIComponent('pushSubs.' + id)}`;
  const res = await fetch(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: {} }),
  });
  return res.ok;
}

// 公開鍵のファイルを、Secrets の秘密鍵に合う公開鍵に書き換える（公開鍵は見られても大丈夫な値）
// GitHub Actions の中で、リポジトリへの書き込みが許されているときだけ動く
async function updatePinnedKey(publicKeyB64) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return false;
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const branch = process.env.GITHUB_REF_NAME || 'main';
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'ouchi-care-note-reminders' };
  const url = `${api}/repos/${repo}/contents/push-public-key.txt`;
  const cur = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  const put = await fetch(url, {
    method: 'PUT', headers,
    body: JSON.stringify({
      message: '通知の公開鍵を Secrets の秘密鍵に合わせる',
      content: Buffer.from(publicKeyB64 + '\n').toString('base64'),
      branch, ...(sha ? { sha } : {}),
    }),
  });
  if (!put.ok) { console.log(`鍵のファイルを書き換えられませんでした（HTTP ${put.status}）`); return false; }
  // アプリ（GitHub Pages）にすぐ反映されるように、ページの作り直しを頼む（失敗しても数分で反映されることが多い）
  const build = await fetch(`${api}/repos/${repo}/pages/builds`, { method: 'POST', headers }).catch(() => null);
  if (!build || !build.ok) console.log('ページの作り直しを頼めませんでした（そのうち反映されます）');
  return true;
}

async function main() {
  if (!privateKey) {
    notice('通知の設定がまだです（Secrets に VAPID_PRIVATE_KEY がありません）。setup.html の手順で設定してください。');
    return;
  }
  let publicKey;
  try {
    publicKey = publicKeyFromPrivate(privateKey);
  } catch {
    return fail('VAPID_PRIVATE_KEY の形式が正しくありません。setup.html で作った「秘密鍵」をそのまま貼ってください。');
  }
  let pinned = '';
  try { pinned = fs.readFileSync('push-public-key.txt', 'utf8').trim(); } catch { /* なし */ }
  let samePair = false;
  try { samePair = !!pinned && b64u.decode(pinned).equals(publicKey); } catch { /* 読めない中身 */ }
  if (!samePair) {
    // 鍵の組が合わないとき（または公開鍵のファイルがないとき）は、秘密鍵に合わせて公開鍵のファイルを書き換える。
    // 端末は今の登録が古い鍵のままなので、ここでは送らない（アプリを開くと新しい鍵で登録し直す）。
    if (await updatePinnedKey(b64u.encode(publicKey))) {
      return notice('公開鍵のファイル（push-public-key.txt）を、Secrets の秘密鍵に合わせて書き換えました。2〜3分待ってから iPhone でアプリを一度開き（🔔が「オン」になっていればOK）、もう一度 Run workflow を押してください。');
    }
    return fail(pinned
      ? 'push-public-key.txt と VAPID_PRIVATE_KEY が別の組み合わせです。setup.html で同じときに作った2つを使ってください。'
      : 'push-public-key.txt がリポジトリにありません。setup.html の手順2をやってください。');
  }

  const res = await fetch(`${DOC_URL}?key=${API_KEY}`);
  if (!res.ok) return fail(`データを読めませんでした（HTTP ${res.status}）`);
  const doc = await res.json();
  let categories = [];
  try { categories = JSON.parse(doc.fields?.categories?.stringValue || '[]'); } catch { return fail('データの形式が読めませんでした'); }
  const subs = parseSubscriptions(doc.fields?.pushSubs);

  const today = todayIn(TIME_ZONE);
  const due = dueTasks(categories, today);
  // 公開リポジトリのログは誰でも見られるので、件数だけ出してタスク名は出さない
  console.log(`今日(${TIME_ZONE}): ${today} / 期限のタスク: ${due.length}件 / 通知先: ${subs.length}台`);

  if (subs.length === 0) return notice('通知を受け取る端末がまだありません。アプリの🔔から「通知をオンにする」を押してください。');
  if (due.length === 0 && !testMode) return console.log('今日やることはないので通知しません。');

  const payload = buildNotification(due, { test: testMode });
  const vapid = { privateKey, publicKey: b64u.encode(publicKey), subject: SUBJECT };
  let sent = 0, removed = 0, failed = 0;
  for (const sub of subs) {
    try {
      const r = await sendPush(sub, payload, vapid, { topic: 'ouchi-care-daily' });
      if (r.ok) sent++;
      else if (r.gone) { if (await removeSubscription(sub.id)) removed++; }
      else { failed++; console.log(`送信失敗: HTTP ${r.status} ${r.detail}`); }
    } catch (e) {
      failed++; console.log(`送信失敗: ${e.message}`);
    }
  }
  console.log(`送信 ${sent}台 / 無効になった端末を削除 ${removed}台 / 失敗 ${failed}台`);
  if (failed && !sent) fail('どの端末にも送れませんでした。');
}

main().catch(e => fail(e.stack || String(e)));
