// 期限の計算と通知文の組み立て（送信やネットワークには触らない純粋な関数）

const DAY = 24 * 60 * 60 * 1000;

/** 'YYYY-MM-DD' を日付だけの通し番号（UTC基準の日数）にする */
export function dayNumber(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  if (!m) return NaN;
  return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY);
}

/** 指定タイムゾーンでの今日の日付 'YYYY-MM-DD' */
export function todayIn(timeZone, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** 残り日数（0 = 今日が期限、マイナス = 超過）。アプリ画面と同じ計算 */
export function daysRemaining(lastDone, cycle, today) {
  return dayNumber(lastDone) + Number(cycle) - dayNumber(today);
}

/** 今日が期限・期限切れのタスクを、超過が長い順に返す */
export function dueTasks(categories, today) {
  const list = [];
  for (const cat of Array.isArray(categories) ? categories : []) {
    for (const t of Array.isArray(cat.tasks) ? cat.tasks : []) {
      const rem = daysRemaining(t.lastDone, t.cycle, today);
      if (Number.isFinite(rem) && rem <= 0) {
        list.push({ category: String(cat.name || ''), icon: String(cat.icon || ''), name: String(t.name || ''), rem });
      }
    }
  }
  return list.sort((a, b) => a.rem - b.rem);
}

/** 通知の中身 */
export function buildNotification(due, { test = false, maxLines = 4 } = {}) {
  const overdue = due.filter(d => d.rem < 0).length;
  const todayCount = due.length - overdue;
  if (due.length === 0) {
    return {
      title: test ? 'テスト通知（おうちケアノート）' : 'おうちケアノート',
      body: test ? '通知は届いています。今日やることはありません。' : '今日やることはありません。',
      tag: 'ouchi-care-daily', count: 0, url: './',
    };
  }
  const parts = [];
  if (overdue) parts.push(`期限切れ${overdue}件`);
  if (todayCount) parts.push(`今日${todayCount}件`);
  const lines = due.slice(0, maxLines).map(d => {
    const when = d.rem < 0 ? `${-d.rem}日超過` : '今日まで';
    return `・${d.category} ${d.name}（${when}）`;
  });
  if (due.length > maxLines) lines.push(`ほか${due.length - maxLines}件`);
  return {
    title: `${test ? 'テスト通知：' : ''}今日やること ${parts.join('・')}`,
    body: lines.join('\n'),
    tag: 'ouchi-care-daily', count: due.length, url: './',
  };
}

/** Firestore の pushSubs（map）から購読一覧を取り出す */
export function parseSubscriptions(pushSubsField) {
  const fields = pushSubsField?.mapValue?.fields || {};
  const subs = [];
  for (const [id, v] of Object.entries(fields)) {
    try {
      const s = JSON.parse(v.stringValue);
      if (s && s.endpoint && s.keys && s.keys.p256dh && s.keys.auth) subs.push({ id, ...s });
    } catch { /* 壊れた行は無視 */ }
  }
  return subs;
}
