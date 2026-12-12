import { sendWebPush } from './webpush.js';
import { makeFirestoreClient } from './firestore.js';
import { occurrencesInRange } from './occurrences.js';
import { syncToGoogle, importFromGoogle } from './gcal.js';
import { verifyIdToken } from './auth.js';

// 哪些群組要同步到哪個 Google 日曆:wrangler.jsonc 的 GCAL_CALENDARS = {"群組id": "日曆id"}
function gcalTarget(env, gid) {
  try { return JSON.parse(env.GCAL_CALENDARS || '{}')[gid] || null; } catch { return null; }
}

const WINDOW_MS = 6 * 60 * 1000; // cron 每 5 分鐘跑一次,用 6 分鐘視窗確保不漏掉、留一點緩衝(實際去重靠 notifiedReminders,不靠這個視窗)
const timeFmt = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    if (req.method === 'POST' && url.pathname === '/notify') {
      const resp = await handleNotify(req, env, ctx);
      for (const [k, v] of Object.entries(CORS_HEADERS)) resp.headers.set(k, v);
      return resp;
    }
    // 手動觸發一次檢查(測試用):要帶正確的 ?key=,避免任何人一直打這個網址消耗 Firestore 額度
    if (env.MANUAL_RUN_TOKEN && url.searchParams.get('key') === env.MANUAL_RUN_TOKEN) {
      await run(env);
      return new Response('ok\n');
    }
    return new Response('not found\n', { status: 404 });
  },
};

// 有人在 App 裡新增/修改行程時,前端會呼叫這個端點,立即通知群組裡「除了自己以外」的其他裝置
// (跟提醒推播是分開的機制:提醒是排程到期才發,這個是動作發生當下就發)
async function handleNotify(req, env, ctx) {
  let body;
  try { body = await req.json(); } catch { return new Response('bad json', { status: 400 }); }
  const { groupId, title, text, eventId, occMs } = body || {};
  if (!groupId || !title || !text || typeof groupId !== 'string') return new Response('missing fields', { status: 400 });
  if (String(title).length > 80 || String(text).length > 300) return new Response('too long', { status: 400 });

  // 身分驗證:必須附上 App 的 Firebase 登入憑證,而且呼叫者必須是這個群組的成員。
  // (以前沒驗證,知道群組 id 的人就能對家人手機發假通知、或一直呼叫消耗額度)
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const uid = token ? await verifyIdToken(token, env.FIREBASE_PROJECT_ID) : null;
  if (!uid) return new Response('unauthorized', { status: 401 });
  const serviceAccount = JSON.parse(env.GCP_SERVICE_ACCOUNT_JSON);
  const fs = makeFirestoreClient(serviceAccount, env.FIREBASE_PROJECT_ID);
  const member = await fs.getDoc(`groups/${groupId}/members/${uid}`).catch(() => null);
  if (!member) return new Response('forbidden', { status: 403 });
  const excludeUid = uid; // 不通知自己(以憑證裡的身分為準,不信任前端傳的值)
  const subs = await fs.listDocs(`groups/${groupId}/pushSubscriptions`).catch(() => []);

  // 有人改行程 → 順便同步到 Google 日曆(等幾秒讓 App 的寫入先完成)
  const calId = gcalTarget(env, groupId);
  if (calId && ctx) {
    ctx.waitUntil((async () => {
      await new Promise(r => setTimeout(r, 5000));
      const [events, cals, tags] = await Promise.all([
        fs.listDocs(`groups/${groupId}/events`), fs.listDocs(`groups/${groupId}/calendars`), fs.listDocs(`groups/${groupId}/personTags`),
      ]);
      await syncToGoogle(env, serviceAccount, groupId, calId, events, namesOf(cals, tags));
    })().catch(e => console.error('Google 日曆即時同步失敗', e.message)));
  }

  let sent = 0;
  for (const sub of subs) {
    if (excludeUid && sub.id === excludeUid) continue;
    const pushSub = { endpoint: sub.data.endpoint, p256dh: sub.data.p256dh, auth: sub.data.auth };
    try {
      await sendWebPush(
        pushSub,
        { title, body: text, eventId: eventId || null, occMs: occMs || null },
        { vapidPublicKey: env.VAPID_PUBLIC_KEY, vapidPrivateKey: env.VAPID_PRIVATE_KEY, vapidSubject: env.VAPID_SUBJECT, ttl: 3600 }
      );
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        await fs.deleteDoc(`groups/${groupId}/pushSubscriptions/${sub.id}`).catch(() => {});
      }
    }
  }
  return new Response(JSON.stringify({ sent }), { headers: { 'Content-Type': 'application/json' } });
}

// 群組行程/訂閱快取存在 KV:只有群組 lastChangeMs 變了(App 有人改資料)才重新向 Firestore 讀取,
// 否則每 5 分鐘的檢查只花 1 次讀取(列出群組)。Firestore 免費額度是每天 5 萬次讀取,照筆數計。
const CACHE_MAX_AGE_MS = 30 * 60 * 1000; // 保險:就算沒偵測到變動,30 分鐘也強制重讀一次(相容還沒更新的舊版 App)

function namesOf(cals, tags) {
  const calendars = {}, tagMap = {};
  for (const c of cals) if (!c.data.deleted) calendars[c.id] = c.data.name;
  for (const t of tags) if (!t.data.deleted) tagMap[t.id] = t.data.name;
  return { calendars, tags: tagMap };
}

async function loadGroupData(env, fs, gid, lastChangeMs, nowMs) {
  const key = `group:${gid}`;
  if (env.CACHE) {
    const cached = await env.CACHE.get(key, 'json').catch(() => null);
    if (cached && cached.lastChangeMs === lastChangeMs && nowMs - cached.fetchedAt < CACHE_MAX_AGE_MS) {
      return { ...cached, fromCache: true };
    }
  }
  const [events, subs, cals, tags] = await Promise.all([
    fs.listDocs(`groups/${gid}/events`),
    fs.listDocs(`groups/${gid}/pushSubscriptions`),
    fs.listDocs(`groups/${gid}/calendars`).catch(() => []),
    fs.listDocs(`groups/${gid}/personTags`).catch(() => []),
  ]);
  // 只留沒刪除的行程(提醒和 Google 日曆同步都用這份),照片不在這裡所以不大
  const live = events.filter(e => !e.data.deleted);
  const data = { lastChangeMs, fetchedAt: nowMs, events: live, subs, names: namesOf(cals, tags) };
  if (env.CACHE) await env.CACHE.put(key, JSON.stringify(data)).catch(e => console.warn('寫入快取失敗', e.message));
  return { ...data, fromCache: false };
}

// Worker 執行環境是 UTC,但重複規則(星期幾、整天、例外日期、重複結束日)要用台灣時間判斷。
// 台灣沒有日光節約,所以把時間平移 +8 小時,用 UTC 當作台灣時間計算,算完再平移回來。
const TPE_OFFSET = 8 * 3600000;
function occurrencesInTaipei(ev, rangeStart, rangeEnd) {
  // startAt/endAt 在 Firestore 裡是 ISO 字串(不是數字),要先轉成毫秒再平移,不能直接相加
  const shifted = { ...ev, startAt: new Date(ev.startAt).getTime() + TPE_OFFSET, endAt: new Date(ev.endAt).getTime() + TPE_OFFSET };
  return occurrencesInRange(shifted, new Date(rangeStart.getTime() + TPE_OFFSET), new Date(rangeEnd.getTime() + TPE_OFFSET))
    .map(o => ({ start: new Date(o.start.getTime() - TPE_OFFSET), end: new Date(o.end.getTime() - TPE_OFFSET) }));
}

async function run(env) {
  const serviceAccount = JSON.parse(env.GCP_SERVICE_ACCOUNT_JSON);
  const fs = makeFirestoreClient(serviceAccount, env.FIREBASE_PROJECT_ID);

  const now = new Date();
  const nowMs = now.getTime();
  // 要找「提醒時間落在現在附近」的行程:提醒最早可設 1 週前 → 往後看 8 天;
  // 整天行程可設「當天幾點」提醒(此時行程已開始)→ 往前看 1 天。
  // (舊版把範圍設成「過去 24 小時~現在」,方向反了,導致只有「準時」提醒會發)
  const rangeStart = new Date(nowMs - WINDOW_MS - 24 * 3600000);
  const rangeEnd = new Date(nowMs + 8 * 24 * 3600000);

  const groups = await fs.listDocs('groups');
  console.log(`檢查 ${groups.length} 個群組`);

  for (const group of groups) {
    const gid = group.id;
    // 先把 agent 加到 Google「排下去」日曆的新行程收進來
    const calId = gcalTarget(env, gid);
    let imported = [];
    if (calId) imported = await importFromGoogle(env, serviceAccount, fs, gid, calId).catch(e => { console.error('Google 匯入失敗', e.message); return []; });

    let events, subs, fromCache, names;
    try {
      // 有匯入新行程就強制重讀(lastChangeMs 傳 -1 讓快取失效)
      ({ events, subs, fromCache, names } = await loadGroupData(env, fs, gid, imported.length ? -1 : (group.data.lastChangeMs || 0), nowMs));
    } catch (e) {
      console.error(`群組 ${gid} 讀取失敗`, e.message);
      continue;
    }
    // Google 日曆同步:內容沒變就不打 API(用 KV 裡的雜湊比對),所以每 5 分鐘跑一次也幾乎沒成本
    if (calId && names) await syncToGoogle(env, serviceAccount, gid, calId, events, names).catch(e => console.error('Google 日曆同步失敗', e.message));

    // 通知家人:有行程從 Google 日曆匯入
    for (const im of imported) {
      const when = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(im.startAt));
      for (const sub of subs) {
        await sendWebPush({ endpoint: sub.data.endpoint, p256dh: sub.data.p256dh, auth: sub.data.auth },
          { title: '📅 排下去', body: `從 Google 日曆新增了「${im.title}」(${when})`, eventId: im.id, occMs: Date.parse(im.startAt) },
          { vapidPublicKey: env.VAPID_PUBLIC_KEY, vapidPrivateKey: env.VAPID_PRIVATE_KEY, vapidSubject: env.VAPID_SUBJECT, ttl: 3600 }).catch(() => {});
      }
    }

    if (!subs.length || !events.length) continue;

    const dueList = [];
    for (const { id: eventId, data: ev } of events) {
      if (ev.deleted) continue;
      const slots = [['reminder', ev.reminder], ['reminder2', ev.reminder2]]
        .filter(([, mins]) => mins !== null && mins !== undefined);
      if (!slots.length) continue;
      const occs = occurrencesInTaipei(ev, rangeStart, rangeEnd);
      for (const occ of occs) {
        for (const [slotName, mins] of slots) {
          const fireAt = occ.start.getTime() - mins * 60000;
          if (fireAt <= nowMs && fireAt > nowMs - WINDOW_MS) {
            dueList.push({ ev, eventId, occ, key: `${eventId}_${occ.start.getTime()}_${slotName}` });
          }
        }
      }
    }
    if (!dueList.length) continue;

    // 有到期提醒才去讀「已發送紀錄」(防止同一筆提醒因排程視窗重疊被重複推播)
    const notified = await fs.listDocs(`groups/${gid}/notifiedReminders`).catch(() => []);
    const notifiedIds = new Set(notified.map(n => n.id));
    const cutoff = nowMs - 48 * 3600000;
    for (const n of notified) {
      if ((n.data.sentAt || 0) < cutoff) await fs.deleteDoc(`groups/${gid}/notifiedReminders/${n.id}`).catch(() => {});
    }
    const toSend = dueList.filter(d => !notifiedIds.has(d.key));
    if (!toSend.length) continue;

    let subsChanged = false;
    for (const sub of subs) {
      const pushSub = { endpoint: sub.data.endpoint, p256dh: sub.data.p256dh, auth: sub.data.auth };
      for (const { ev, eventId, occ } of toSend) {
        const timeStr = ev.allDay ? '今天' : timeFmt.format(occ.start);
        const payload = { title: '📅 ' + ev.title, body: timeStr, eventId, occMs: occ.start.getTime() };
        try {
          await sendWebPush(
            pushSub,
            payload,
            { vapidPublicKey: env.VAPID_PUBLIC_KEY, vapidPrivateKey: env.VAPID_PRIVATE_KEY, vapidSubject: env.VAPID_SUBJECT, ttl: 3600 }
          );
          console.log('推播成功', sub.id, ev.title);
        } catch (e) {
          console.error('推播失敗', sub.id, 'statusCode=', e.statusCode, 'message=', e.message);
          if (e.statusCode === 404 || e.statusCode === 410) {
            // 訂閱失效(裝置解除安裝/清除資料)→ 清掉,避免下次繼續打失敗
            await fs.deleteDoc(`groups/${gid}/pushSubscriptions/${sub.id}`).catch(() => {});
            subsChanged = true;
            break;
          }
        }
      }
    }
    if (subsChanged && env.CACHE) await env.CACHE.delete(`group:${gid}`).catch(() => {});

    // 不論每個裝置發送成功與否,整批標記為已處理,避免視窗重疊或個別裝置失敗造成重試風暴
    for (const { key } of toSend) {
      await fs.putDoc(`groups/${gid}/notifiedReminders/${key}`, { sentAt: nowMs }).catch(() => {});
    }
    console.log(`群組 ${gid}: ${toSend.length} 筆到期提醒 x ${subs.length} 個訂閱裝置${fromCache ? '(快取)' : ''}`);
  }
}
