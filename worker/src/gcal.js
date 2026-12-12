// 排下去 → Google 日曆 單向同步
// 讓 ChatGPT / Claude 等小助手透過它們的「Google 日曆連接器」讀到排下去的行程。
// 只會「排下去 → Google」單向寫入;在 Google 那邊改的東西會在下次同步被蓋回去。
//
// 做法:每筆行程轉成 Google 事件內容,算一個雜湊存在 KV(gcal:{群組id});
// 內容有變才呼叫 Google API,沒變就完全不打 API。
// Cloudflare Workers 免費方案每次執行最多約 50 個對外請求,所以每次最多處理 BUDGET 筆,
// 第一次同步大量行程時會分好幾輪(每 5 分鐘一輪)慢慢補完。
import { getAccessToken } from './firestore.js';

const CAL_SCOPE = 'https://www.googleapis.com/auth/calendar';
const TPE = 8 * 3600000;
const BUDGET = 30;
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// 台灣時間的日期字串 YYYY-MM-DD
const tpeYMD = (ms) => new Date(ms + TPE).toISOString().slice(0, 10);
const addDaysYMD = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const compact = (ymd) => ymd.replace(/-/g, '');

// Google 事件 id 只能用 a-v、0-9 → 把排下去的 id 轉成 16 進位,前面加 p
function googleId(eventId) {
  return 'p' + Array.from(new TextEncoder().encode(eventId), b => b.toString(16).padStart(2, '0')).join('');
}

function buildRecurrence(ev, startMs) {
  if (!ev.repeat || ev.repeat === 'none') return undefined;
  const interval = Math.max(1, ev.interval || 1);
  let rule;
  if (ev.repeat === 'daily') rule = `FREQ=DAILY;INTERVAL=${interval}`;
  else if (ev.repeat === 'weekday') rule = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
  else if (ev.repeat === 'weekly') {
    rule = `FREQ=WEEKLY;INTERVAL=${interval}`;
    if (ev.byDay && ev.byDay.length) rule += ';BYDAY=' + [...ev.byDay].sort().map(d => WD[d]).join(',');
  } else if (ev.repeat === 'monthly') rule = `FREQ=MONTHLY;INTERVAL=${interval}`;
  else if (ev.repeat === 'yearly') rule = `FREQ=YEARLY;INTERVAL=${interval}`;
  else return undefined;
  if (ev.repeatUntil) {
    // 重複結束日當天(台灣時間 23:59:59)還算在內
    rule += ev.allDay ? `;UNTIL=${compact(ev.repeatUntil)}` : `;UNTIL=${compact(ev.repeatUntil)}T155959Z`;
  }
  const out = ['RRULE:' + rule];
  const exdates = ev.exdates || [];
  if (exdates.length) {
    if (ev.allDay) out.push('EXDATE;VALUE=DATE:' + exdates.map(compact).join(','));
    else {
      const hms = new Date(startMs + TPE).toISOString().slice(11, 19).replace(/:/g, '');
      out.push('EXDATE;TZID=Asia/Taipei:' + exdates.map(d => `${compact(d)}T${hms}`).join(','));
    }
  }
  return out;
}

export function toGoogleEvent(ev, names) {
  const startMs = new Date(ev.startAt).getTime();
  const endMs = new Date(ev.endAt).getTime();
  if (!Number.isFinite(startMs)) return null;
  const desc = [];
  if (ev.notes) desc.push(ev.notes);
  if (ev.url) desc.push(ev.url);
  const meta = [];
  const calName = names.calendars[ev.calendarId];
  if (calName) meta.push(`行事曆:${calName}`);
  const tagNames = (ev.tagIds || []).map(t => names.tags[t]).filter(Boolean);
  if (tagNames.length) meta.push(`參加:${tagNames.join('、')}`);
  if (meta.length) desc.push(meta.join(' / '));
  desc.push('(由「給他排下去」自動同步,要修改請回排下去 App)');

  const body = {
    summary: ev.title || '(無標題)',
    location: ev.location || '',
    description: desc.join('\n\n'),
    status: 'confirmed',
    reminders: { useDefault: false, overrides: [] }, // 提醒由排下去自己發,Google 不要再提醒一次
    extendedProperties: { private: { paixiaqu: '1' } },
  };
  if (ev.allDay) {
    const s = tpeYMD(startMs);
    let e = addDaysYMD(tpeYMD(Number.isFinite(endMs) ? endMs : startMs), 1); // Google 的整天結束日不含當天
    if (e <= s) e = addDaysYMD(s, 1);
    body.start = { date: s };
    body.end = { date: e };
  } else {
    const e = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 3600000;
    body.start = { dateTime: new Date(startMs).toISOString(), timeZone: 'Asia/Taipei' };
    body.end = { dateTime: new Date(e).toISOString(), timeZone: 'Asia/Taipei' };
  }
  const rec = buildRecurrence(ev, startMs);
  if (rec) body.recurrence = rec;
  return body;
}

async function hash(str) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

// events: [{id, data}](含已刪除的也沒關係,會被當成要從 Google 移除)
// names: { calendars: {id: 名稱}, tags: {id: 名稱} }
export async function syncToGoogle(env, serviceAccount, gid, calendarId, events, names) {
  if (!env.CACHE) return { skipped: 'no KV' };
  const key = `gcal:${gid}`;
  let state = await env.CACHE.get(key, 'json').catch(() => null);
  if (!state || state.calendarId !== calendarId) state = { calendarId, map: {} };

  // 算出「應該在 Google 上的樣子」
  const desired = {};
  for (const { id, data } of events) {
    if (data.deleted) continue;
    const body = toGoogleEvent(data, names);
    if (body) desired[id] = { body, h: await hash(JSON.stringify(body)) };
  }
  const toUpsert = Object.keys(desired).filter(id => state.map[id] !== desired[id].h);
  const toDelete = Object.keys(state.map).filter(id => !desired[id]);
  if (!toUpsert.length && !toDelete.length) return { upserted: 0, deleted: 0, remaining: 0 };

  const token = await getAccessToken(serviceAccount, CAL_SCOPE);
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  let budget = BUDGET, upserted = 0, deleted = 0, errors = 0;

  for (const id of toDelete) {
    if (budget-- <= 0) break;
    const r = await fetch(`${base}/${googleId(id)}`, { method: 'DELETE', headers: H });
    if (r.ok || r.status === 404 || r.status === 410) { delete state.map[id]; deleted++; }
    else { errors++; console.error('Google 刪除失敗', id, r.status, (await r.text()).slice(0, 200)); }
  }
  for (const id of toUpsert) {
    if (budget-- <= 0) break;
    const gidE = googleId(id);
    const payload = JSON.stringify({ ...desired[id].body, id: gidE });
    // 先試著更新;不存在(404)就新增
    let r = await fetch(`${base}/${gidE}`, { method: 'PUT', headers: H, body: payload });
    if (r.status === 404) {
      if (budget-- <= 0) break;
      r = await fetch(base, { method: 'POST', headers: H, body: payload });
    }
    if (r.ok) { state.map[id] = desired[id].h; upserted++; }
    else { errors++; console.error('Google 寫入失敗', id, r.status, (await r.text()).slice(0, 200)); }
  }
  await env.CACHE.put(key, JSON.stringify(state));
  const remaining = Object.keys(desired).filter(id => state.map[id] !== desired[id].h).length
    + Object.keys(state.map).filter(id => !desired[id]).length;
  console.log(`Google 日曆同步 ${gid}: 寫入 ${upserted}、刪除 ${deleted}、失敗 ${errors}、待處理 ${remaining}`);
  return { upserted, deleted, errors, remaining };
}

// ───────────────────────── Google → 排下去(只收「新增」)─────────────────────────
// 使用者的 agent(讀 Gmail 後)把行程加到 Google「排下去」日曆 → 這裡發現「不是排下去同步過去的」行程,
// 就建成排下去的行程(全家同步、提醒推播都會有),再把 Google 上那筆原始的刪掉,
// 之後由上面的 syncToGoogle 用排下去自己的 id 重新寫回 Google(避免重複)。
// 用 Google 的 syncToken 只抓有變動的部分,平常每次只打 1 個 API。

const IMPORT_MAX = 8; // 每輪最多匯入幾筆(Workers 免費方案對外請求數有限)
const WD_IDX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function parseRRule(recurrence) {
  const line = (recurrence || []).find(r => r.startsWith('RRULE:'));
  if (!line) return {};
  const p = Object.fromEntries(line.slice(6).split(';').map(kv => kv.split('=')));
  const freq = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' }[p.FREQ];
  if (!freq) return {};
  const out = { repeat: freq, interval: p.INTERVAL ? Number(p.INTERVAL) : null };
  if (freq === 'weekly' && p.BYDAY) {
    const days = p.BYDAY.split(',').map(d => WD_IDX[d.slice(-2)]).filter(d => d !== undefined);
    if (days.length) out.byDay = days;
  }
  if (p.UNTIL) {
    // UNTIL 可能是 20270101 或 20270101T155959Z,取台灣時間的日期
    const u = p.UNTIL.length === 8 ? Date.parse(`${p.UNTIL.slice(0, 4)}-${p.UNTIL.slice(4, 6)}-${p.UNTIL.slice(6, 8)}T00:00:00+08:00`)
      : Date.parse(`${p.UNTIL.slice(0, 4)}-${p.UNTIL.slice(4, 6)}-${p.UNTIL.slice(6, 8)}T${p.UNTIL.slice(9, 11)}:${p.UNTIL.slice(11, 13)}:00Z`);
    if (Number.isFinite(u)) out.repeatUntil = tpeYMD(u);
  }
  return out;
}

function fromGoogleEvent(item, calendarId) {
  let allDay, startAt, endAt;
  if (item.start?.date) {
    allDay = true;
    startAt = new Date(Date.parse(item.start.date + 'T00:00:00+08:00')).toISOString();
    const lastDay = addDaysYMD(item.end?.date || addDaysYMD(item.start.date, 1), -1); // Google 結束日不含當天
    endAt = new Date(Date.parse((lastDay < item.start.date ? item.start.date : lastDay) + 'T23:59:00+08:00')).toISOString();
  } else if (item.start?.dateTime) {
    allDay = false;
    startAt = new Date(item.start.dateTime).toISOString();
    endAt = new Date(item.end?.dateTime || Date.parse(item.start.dateTime) + 3600000).toISOString();
  } else return null;
  const popup = (item.reminders?.overrides || []).filter(r => r.method === 'popup').map(r => r.minutes);
  const rr = parseRRule(item.recurrence);
  return {
    calendarId, title: item.summary || '(無標題)', allDay, startAt, endAt,
    repeat: rr.repeat || 'none', repeatUntil: rr.repeatUntil || null, exdates: [],
    interval: rr.interval || null, byDay: rr.byDay || null,
    // Google 有設提醒就沿用;沒設就用預設:一般行程 30 分鐘前、整天行程當天早上 9 點
    reminder: popup.length ? popup[0] : (allDay ? -540 : 30), reminder2: popup.length > 1 ? popup[1] : null,
    color: null, tagIds: [], location: item.location || '', url: '',
    notes: [item.description || '', '(從 Google 日曆匯入)'].filter(Boolean).join('\n\n'),
    photoIds: [], createdBy: null, attendees: [], deleted: false, updatedAtMs: Date.now(),
  };
}

// 回傳匯入的行程清單 [{id, title, startAt}]
export async function importFromGoogle(env, serviceAccount, fs, gid, gcalId) {
  if (!env.CACHE) return [];
  const key = `gcalin:${gid}`;
  let st = await env.CACHE.get(key, 'json').catch(() => null);
  if (!st || st.calendarId !== gcalId) st = { calendarId: gcalId, syncToken: null };

  const token = await getAccessToken(serviceAccount, CAL_SCOPE);
  const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(gcalId)}/events`;

  // 抓變動:有 syncToken 就只抓變動的;沒有(第一次)就全抓一次
  const items = [];
  let pageToken = '', nextSyncToken = null, pages = 0;
  do {
    const qs = new URLSearchParams({ maxResults: '250' });
    if (st.syncToken) qs.set('syncToken', st.syncToken);
    if (pageToken) qs.set('pageToken', pageToken);
    const r = await fetch(`${base}?${qs}`, { headers: H });
    if (r.status === 410) { // syncToken 過期 → 下次重新全抓
      await env.CACHE.put(key, JSON.stringify({ calendarId: gcalId, syncToken: null }));
      return [];
    }
    if (!r.ok) throw new Error('讀取 Google 日曆失敗 ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const data = await r.json();
    items.push(...(data.items || []));
    pageToken = data.nextPageToken || '';
    nextSyncToken = data.nextSyncToken || nextSyncToken;
  } while (pageToken && ++pages < 5);

  // 只收「不是排下去自己同步過去的」、沒被取消的行程
  const foreign = items.filter(i => i.status !== 'cancelled' && i.extendedProperties?.private?.paixiaqu !== '1' && !i.recurringEventId);
  const imported = [];
  if (foreign.length) {
    // 放到「個人」行事曆(找不到就用第一本)
    const cals = (await fs.listDocs(`groups/${gid}/calendars`)).filter(c => !c.data.deleted);
    const cal = cals.find(c => c.data.name === '個人') || cals[0];
    for (const item of foreign.slice(0, IMPORT_MAX)) {
      const ev = fromGoogleEvent(item, cal ? cal.id : '');
      if (!ev) continue;
      const id = newId();
      try {
        await fs.putDoc(`groups/${gid}/events/${id}`, ev);
        // 寫進排下去成功才刪 Google 原始那筆;之後 syncToGoogle 會用排下去的 id 寫回去
        await fetch(`${base}/${encodeURIComponent(item.id)}`, { method: 'DELETE', headers: H });
        imported.push({ id, title: ev.title, startAt: ev.startAt });
      } catch (e) { console.error('匯入失敗', item.summary, e.message); }
    }
  }
  // 還有沒處理完的就先不更新 syncToken,下一輪重抓(已匯入的那幾筆在 Google 已刪除,不會重複)
  if (foreign.length <= IMPORT_MAX && nextSyncToken && nextSyncToken !== st.syncToken) {
    await env.CACHE.put(key, JSON.stringify({ calendarId: gcalId, syncToken: nextSyncToken }));
  }
  if (imported.length) {
    await fs.patchFields(`groups/${gid}`, { lastChangeMs: Date.now() });
    console.log(`從 Google 匯入 ${imported.length} 筆:`, imported.map(i => i.title).join('、'));
  }
  return imported;
}
