// 給他排下去 — 主程式
import { db } from './db.js';
import { sync, PHOTO_MAX_BASE64 } from './sync.js';
import { HOLIDAYS, refreshHolidays } from './holidays.js';

const $ = id => document.getElementById(id);
const HOUR_H = 48; // 時間軸每小時高度(px)
const PALETTE = ['#4A7CFA', '#F26B6B', '#F5A623', '#2FB380', '#9B59D0', '#E85D9E', '#17A2B8', '#8B6F47', '#607D8B', '#D4A017'];
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

// ── 狀態 ──
let calendars = [];
let events = [];
let personTags = [];
let tagFormColor = PALETTE[0];
let view = 'month';
let cursor = new Date();      // 目前檢視的月/週/日基準
let selectedDay = new Date(); // 月檢視選取的日期
let editingEvent = null;      // 編輯中的行程
let editingOccStart = null;   // 編輯中的重複行程「這一次」的開始時間 (ms)
let editingPhotos = [];       // 編輯中的照片 [{id, data}]
let colorAutoMode = false;    // 顏色是否還在「依標題自動建議」狀態(使用者手動選過就關閉)
let lastTapDateStr = null, lastTapAt = 0; // 月曆格子「點兩下」判斷用(自訂時間窗,比瀏覽器原生 dblclick 寬鬆)
const DOUBLE_TAP_MS = 600;
let editingCal = null;        // 編輯中的行事曆
let calFormColor = PALETTE[0];
let todos = [];
let unsubDetailComments = null; // 行程詳情開啟中的留言即時監聽
let copySource = null;          // 複製到其他日期:{ ev, durMs }
let copySelectedDates = new Set();
let copyCursor = new Date();

// ── 日期工具 ──
const fmtYMD = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fmtHM = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const startOfDay = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const endOfDay = d => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; };
const startOfWeek = d => { const x = startOfDay(d); x.setDate(x.getDate() - x.getDay()); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

function calById(id) { return calendars.find(c => c.id === id) || { name: '?', color: '#999' }; }
// 沒有存死顏色(color=null)的話,動態照「參加者標籤優先、其次行事曆顏色」決定,標籤/行事曆顏色之後改了也會自動跟著變
function evColor(ev) {
  if (ev.color) return ev.color;
  if (ev.tagIds && ev.tagIds.length) {
    const tag = personTags.find(t => t.id === ev.tagIds[0] && !t.deleted);
    if (tag) return tag.color;
  }
  return calById(ev.calendarId).color;
}

// 顏色決定順序:參加者標籤優先 → 家庭/工作/個人的行事曆顏色 → 都沒有就隨機給一個沒被佔用的顏色
// dynamic=true 表示這個顏色是跟著標籤/行事曆算出來的,存檔時可以留 null 讓它以後自動跟著變(例如標籤顏色改了就跟著改);
// dynamic=false(隨機)則要把當下決定的顏色固定存下來,不然每次都會變
const DEFAULT_CAL_NAMES = ['家庭', '工作', '個人'];
function resolveAutoColor(tagIds, calendarId) {
  if (tagIds && tagIds.length) {
    const tag = personTags.find(t => t.id === tagIds[0] && !t.deleted);
    if (tag) return { color: tag.color, dynamic: true };
  }
  const cal = calById(calendarId);
  if (cal && DEFAULT_CAL_NAMES.includes(cal.name)) return { color: cal.color, dynamic: true };
  return { color: pickUnusedColor(), dynamic: false };
}
function pickUnusedColor() {
  const used = new Set([
    ...personTags.filter(t => !t.deleted).map(t => t.color),
    ...calendars.filter(c => !c.deleted && DEFAULT_CAL_NAMES.includes(c.name)).map(c => c.color),
  ]);
  const free = PALETTE.filter(c => !used.has(c));
  const pool = free.length ? free : PALETTE;
  return pool[Math.floor(Math.random() * pool.length)];
}
// 把字串依字數平均切成 n 段(給跨日行程橫幅用,例如「花蓮三天二夜」切 3 天就變成「花蓮」「三天」「二夜」)
function splitEven(str, n) {
  if (n <= 1) return [str];
  const len = str.length;
  const base = Math.floor(len / n);
  const extra = len % n;
  const parts = [];
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    parts.push(str.slice(idx, idx + size));
    idx += size;
  }
  return parts;
}

// ── 重複行程展開:回傳指定範圍內的「行程實例」 ──
function occurrencesInRange(rangeStart, rangeEnd) {
  const out = [];
  const visibleCals = new Set(calendars.filter(c => !c.hidden).map(c => c.id));
  for (const ev of events) {
    if (ev.deleted || !visibleCals.has(ev.calendarId)) continue;
    const evStart = new Date(ev.start);
    const evEnd = new Date(ev.end);
    const durMs = evEnd - evStart;
    if (!ev.repeat || ev.repeat === 'none') {
      if (evStart <= rangeEnd && evEnd >= rangeStart) out.push({ ev, start: evStart, end: evEnd });
      continue;
    }
    // 從行程開始日往後展開到範圍結束(上限 500 次防呆;跳過已排除的單次;超過重複結束日就停止)
    const exdates = ev.exdates || [];
    const until = ev.repeatUntil ? new Date(ev.repeatUntil + 'T23:59:59') : null;
    const interval = Math.max(1, ev.interval || 1);

    if (ev.repeat === 'weekly' && ev.byDay && ev.byDay.length) {
      // 每週重複可複選多個星期幾(例如週一+週三);以「週」為單位往前推進,套用 interval
      let weekStart = startOfWeek(evStart);
      const days = [...ev.byDay].sort((a, b) => a - b);
      for (let w = 0; w < 500 && weekStart <= rangeEnd; w++) {
        if (until && weekStart > until) break;
        if (w % interval === 0) {
          for (const wd of days) {
            const occDate = addDays(weekStart, wd);
            occDate.setHours(evStart.getHours(), evStart.getMinutes(), evStart.getSeconds(), 0);
            if (occDate < evStart) continue;
            if (until && occDate > until) continue;
            const occEnd = new Date(occDate.getTime() + durMs);
            if (occEnd >= rangeStart && occDate <= rangeEnd && !exdates.includes(fmtYMD(occDate))) {
              out.push({ ev, start: occDate, end: occEnd });
            }
          }
        }
        weekStart = addDays(weekStart, 7);
      }
      continue;
    }

    let cur = new Date(evStart);
    for (let i = 0; i < 500 && cur <= rangeEnd; i++) {
      if (until && cur > until) break;
      const occEnd = new Date(cur.getTime() + durMs);
      if (occEnd >= rangeStart && !exdates.includes(fmtYMD(cur))) out.push({ ev, start: new Date(cur), end: occEnd });
      if (ev.repeat === 'daily') cur = addDays(cur, interval);
      else if (ev.repeat === 'weekday') { do { cur = addDays(cur, 1); } while (cur.getDay() === 0 || cur.getDay() === 6); }
      else if (ev.repeat === 'weekly') cur = addDays(cur, 7 * interval);
      else if (ev.repeat === 'monthly') { cur = new Date(cur); cur.setMonth(cur.getMonth() + interval); }
      else if (ev.repeat === 'yearly') { cur = new Date(cur); cur.setFullYear(cur.getFullYear() + interval); }
      else break;
    }
  }
  out.sort((a, b) => (b.ev.allDay - a.ev.allDay) || (a.start - b.start));
  return out;
}

function occurrencesOnDay(day) {
  const s = startOfDay(day), e = endOfDay(day);
  return occurrencesInRange(s, e).filter(o => o.start <= e && o.end >= s);
}

// ── Toast ──
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ── 初始化 ──
async function init() {
  calendars = await db.getAll('calendars');
  if (calendars.filter(c => !c.deleted).length === 0) {
    const defaults = [
      { name: '家庭', color: '#F26B6B' },
      { name: '工作', color: '#4A7CFA' },
      { name: '個人', color: '#2FB380' },
    ];
    for (const d of defaults) {
      const cal = { id: db.uid(), ...d, hidden: false, deleted: false, updatedAt: Date.now() };
      await db.put('calendars', cal);
    }
    calendars = await db.getAll('calendars');
  }
  events = await db.getAll('events');
  todos = await db.getAll('todos');
  personTags = await db.getAll('personTags');

  bindUI();
  render();
  registerSW();
  startReminderLoop();
  startClock();
  refreshHolidays().then(changed => { if (changed) render(); }).catch(() => {});
  sync.init({
    onRemoteChange: async () => {
      calendars = await db.getAll('calendars');
      events = await db.getAll('events');
      todos = await db.getAll('todos');
      personTags = await db.getAll('personTags');
      render();
      renderSettings();
      renderTodoList();
    },
    toast,
  });
  renderSettings();

  // 點通知打開 App:網址帶 ?event=ID&occ=時間,直接跳到那筆行程
  const qs = new URLSearchParams(location.search);
  if (qs.get('event')) {
    history.replaceState(null, '', location.pathname);
    openEventFromNotification(qs.get('event'), +qs.get('occ') || null);
  }
  // App 已經開著(在背景)時,Service Worker 會改用訊息通知要打開哪一筆
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'openEvent') openEventFromNotification(e.data.eventId, e.data.occMs || null);
    });
  }

  // 從邀請連結(?join=CODE)打開的話,自動帶入邀請碼並打開設定頁的家人共享區塊
  const joinCode = new URLSearchParams(location.search).get('join');
  if (joinCode) {
    history.replaceState(null, '', location.pathname);
    setTimeout(() => {
      renderSettings();
      $('settingsPage').classList.add('open');
      $('joinCode').value = joinCode.toUpperCase();
      toast('偵測到邀請連結,按「加入」即可');
    }, 300);
  }
}

// 從通知打開某筆行程:切到那天並打開詳情。
// 家人剛新增的行程可能還沒同步到這台手機,所以找不到時每 0.5 秒重試,最多等 8 秒。
async function openEventFromNotification(eventId, occMs, tries = 0) {
  const ev = events.find(e => e.id === eventId && !e.deleted);
  if (!ev) {
    if (tries < 16) setTimeout(() => openEventFromNotification(eventId, occMs, tries + 1), 500);
    else toast('找不到這筆行程(可能已被刪除)');
    return;
  }
  const d = new Date(occMs || ev.start);
  cursor = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  render();
  showDetail(eventId, occMs || undefined);
}

// ── 畫面渲染 ──
function render() {
  renderTitle();
  if (view === 'month') renderMonth();
  else if (view === 'week') renderWeek();
  else if (view === 'year') renderYear();
  else renderDay();
}

function renderTitle() {
  const y = cursor.getFullYear(), m = cursor.getMonth() + 1;
  if (view === 'day') $('titleText').textContent = `${y}年${m}月${cursor.getDate()}日 (${WEEKDAYS[cursor.getDay()]})`;
  else if (view === 'year') $('titleText').textContent = `${y}年`;
  else $('titleText').textContent = `${y}年${m}月`;
}

// ── 月檢視 ──
// 把「畫出某個月份的 42 格 HTML」跟「刷新真正畫面上的月曆」拆開,
// 這樣左右滑動時可以額外畫一份上/下個月的格子當作拖曳預覽,放開手指才真的切換月份。
function buildMonthCells(forMonth) {
  const first = new Date(forMonth.getFullYear(), forMonth.getMonth(), 1);
  const gridStart = startOfWeek(first);
  const cells = [];
  const today = new Date();
  const rangeEnd = addDays(gridStart, 42);
  const occs = occurrencesInRange(gridStart, endOfDay(addDays(rangeEnd, -1)));

  // 跨日行程(如「花蓮三天二夜」)→ 把標題依字數平均切開,分別顯示在它橫跨的每一天(同一列內),而不是只在第一天顯示
  const barTextMap = new Map();
  for (const o of occs.filter(o => fmtYMD(o.start) !== fmtYMD(o.end))) {
    const occKey = o.ev.id + '_' + o.start.getTime();
    const touches = [];
    for (let i = 0; i < 42; i++) {
      const d = addDays(gridStart, i);
      touches.push(o.start <= endOfDay(d) && o.end >= startOfDay(d));
    }
    let i = 0;
    while (i < 42) {
      if (!touches[i]) { i++; continue; }
      let j = i;
      while (j < 42 && touches[j] && j % 7 !== 6) j++;
      const segEnd = (j < 42 && touches[j] && j % 7 === 6) ? j : j - 1;
      const days = segEnd - i + 1;
      const chunks = splitEven(o.ev.title, days);
      for (let k = 0; k < days; k++) barTextMap.set(`${i + k}|${occKey}`, chunks[k]);
      i = segEnd + 1;
    }
  }

  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i);
    const dYMD = fmtYMD(d);
    const dayOccs = occs.filter(o => o.start <= endOfDay(d) && o.end >= startOfDay(d));
    const isOther = d.getMonth() !== forMonth.getMonth();
    const holiday = HOLIDAYS[dYMD];
    const cls = ['mcell'];
    if (isOther) cls.push('other');
    if (sameDay(d, today)) cls.push('today');
    if (sameDay(d, selectedDay)) cls.push('selected');
    if (d.getDay() === 0) cls.push('sun');
    if (d.getDay() === 6) cls.push('sat');
    if (holiday) cls.push('hol');
    const lunar = holiday ? '' : lunarDayLabel(d);
    const holHtml = holiday
      ? `<div class="mcell-holname">${holiday}</div>`
      : (lunar ? `<div class="mcell-lunar">${lunar}</div>` : '');
    const maxChips = holHtml ? 2 : 3;

    // 單一行程跨多天(如「花蓮三天二夜」)→ 畫成連續色塊,週內不中斷,只在每列開頭顯示標題
    const multiDayOccs = dayOccs.filter(o => fmtYMD(o.start) !== fmtYMD(o.end));
    const singleDayOccs = dayOccs.filter(o => fmtYMD(o.start) === fmtYMD(o.end));
    const isRowStartCol = i % 7 === 0;
    const isRowEndCol = i % 7 === 6;
    const bars = multiDayOccs.map(o => {
      const isTrueStart = dYMD === fmtYMD(o.start);
      const isTrueEnd = dYMD === fmtYMD(o.end);
      const rowStart = isRowStartCol || isTrueStart;
      const rowEnd = isRowEndCol || isTrueEnd;
      const barCls = ['mday-bar'];
      if (isTrueStart) barCls.push('round-l'); else if (!rowStart) barCls.push('bleed-l');
      if (isTrueEnd) barCls.push('round-r'); else if (!rowEnd) barCls.push('bleed-r');
      const chunkText = barTextMap.get(`${i}|${o.ev.id}_${o.start.getTime()}`) || '';
      return `<div class="${barCls.join(' ')}" style="background:${evColor(o.ev)}">${esc(chunkText)}</div>`;
    }).join('');

    // 每個工作日重複的行程(通常是天天出現的短提醒)改用小圓點,把文字空間留給真正的當天行程;
    // 但如果當天沒有其他行程,格子會顯得空空的,這時改回顯示文字比較好認
    let textOccs, dotOccs;
    if (singleDayOccs.length <= maxChips) {
      // 格子放得下當天所有行程 → 一律照正常文字顯示,不用縮成圓點
      textOccs = singleDayOccs;
      dotOccs = [];
    } else {
      const weekdayOccs = singleDayOccs.filter(o => o.ev.repeat === 'weekday');
      const otherOccs = singleDayOccs.filter(o => o.ev.repeat !== 'weekday');
      if (!otherOccs.length) {
        // 當天只有每工作日重複的行程,沒有別的需要讓位,照樣顯示文字
        textOccs = weekdayOccs;
        dotOccs = [];
      } else {
        // 放不下 → 每工作日重複的先縮成圓點,把有限的文字空間讓給其他行程
        textOccs = otherOccs;
        dotOccs = weekdayOccs;
      }
    }
    // 當天行程數量少、格子有多餘空間時,把 chip 放大顯示更完整的標題;行程多就自動縮回緊湊樣式
    const sizeCls = !bars && textOccs.length === 1 ? 'chip-roomy' : (!bars && textOccs.length === 2 ? 'chip-cozy' : '');
    let chips = textOccs.slice(0, maxChips).map(o =>
      `<div class="chip ${sizeCls}" style="background:${evColor(o.ev)}">${esc(o.ev.title)}</div>`).join('');
    if (textOccs.length > maxChips) chips += `<div class="chip more">+${textOccs.length - maxChips}</div>`;
    if (dotOccs.length) {
      chips += `<div class="mcell-dots">${dotOccs.map(o =>
        `<span class="mdot" style="background:${evColor(o.ev)}"></span>`).join('')}</div>`;
    }
    cells.push(`<div class="${cls.join(' ')}" data-date="${dYMD}"><div class="mcell-num">${d.getDate()}</div>${holHtml}${bars}${chips}</div>`);
  }
  return cells.join('');
}

function renderMonth() {
  const wr = $('weekdayRow');
  wr.innerHTML = WEEKDAYS.map((w, i) =>
    `<span class="${i === 0 ? 'wd-sun' : i === 6 ? 'wd-sat' : ''}">${w}</span>`).join('');

  $('monthGrid').innerHTML = buildMonthCells(cursor);
  $('monthGrid').querySelectorAll('.mcell').forEach(c => {
    const cellDate = () => {
      const [y, m, dd] = c.dataset.date.split('-').map(Number);
      return new Date(y, m - 1, dd);
    };
    c.onclick = () => {
      const clicked = cellDate();
      const now = Date.now();
      // 兩種情況都直接跳出當天總表:快速點兩下,或這天本來就已經是選取狀態(再點一下等於「看這天」)
      const alreadySelected = sameDay(clicked, selectedDay);
      const isDoubleTap = lastTapDateStr === c.dataset.date && (now - lastTapAt) < DOUBLE_TAP_MS;
      lastTapDateStr = c.dataset.date;
      lastTapAt = now;
      selectedDay = clicked;
      if (selectedDay.getMonth() !== cursor.getMonth()) {
        cursor = new Date(selectedDay);
        renderTitle();
      }
      if (isDoubleTap || alreadySelected) {
        lastTapAt = 0; // 避免連點三次時第三下又被判定成雙擊
        renderMonth();
        openDayAgenda(selectedDay);
        return;
      }
      renderMonth();
    };
  });
}

// 月檢視格子點兩下 → 跳出當天完整行程總表(sheet,往下滑可關閉)
function openDayAgenda(d) {
  const lunar = lunarFullLabel(d);
  const hol = HOLIDAYS[fmtYMD(d)];
  $('dayAgendaTitle').textContent = `${d.getMonth() + 1}月${d.getDate()}日 (${WEEKDAYS[d.getDay()]})`
    + (lunar ? ` · ${lunar}` : '') + (hol ? ` · ${hol} 🎉` : '');
  const occs = occurrencesOnDay(d);
  $('dayAgendaList').innerHTML = occs.length ? occs.map(o => {
    const cal = calById(o.ev.calendarId);
    const time = o.ev.allDay ? '全天' : `${fmtHM(o.start)} - ${fmtHM(o.end)}`;
    const icons = [o.ev.location ? '📍' : '', (o.ev.photos && o.ev.photos.length) ? '📎' : '', o.ev.url ? '🔗' : '', o.ev.notes ? '📝' : '', (o.ev.repeat && o.ev.repeat !== 'none') ? '🔁' : ''].join('');
    return `<div class="ev-row" data-id="${o.ev.id}" data-occ="${o.start.getTime()}">
      <div class="ev-row-bar" style="background:${evColor(o.ev)}"></div>
      <div class="ev-row-main">
        <div class="ev-row-title">${esc(o.ev.title)}</div>
        <div class="ev-row-time">${time} · ${esc(cal.name)}</div>
      </div>
      <div class="ev-row-icons">${icons}</div>
    </div>`;
  }).join('') : `<div class="empty-hint">沒有行程,按「＋」新增</div>`;
  $('dayAgendaList').querySelectorAll('.ev-row').forEach(r => {
    r.onclick = () => { $('dayAgendaBackdrop').classList.remove('open'); showDetail(r.dataset.id, +r.dataset.occ); };
  });
  $('dayAgendaBackdrop').classList.add('open');
}

// ── 重疊行程並排:回傳每筆的 {col, total}(同時段的行程分欄顯示) ──
function layoutTimed(items) {
  // items: [{s, e, ...}] 依開始時間排序後,重疊的分到不同欄
  items.sort((a, b) => a.s - b.s || b.e - a.e);
  const colEnds = [];   // 每欄目前的結束時間
  let cluster = [];     // 目前重疊群
  let clusterEnd = -Infinity;
  const finalize = () => {
    for (const it of cluster) it.total = colEnds.length;
    cluster = [];
    colEnds.length = 0;
  };
  for (const it of items) {
    if (cluster.length && it.s >= clusterEnd) finalize();
    let col = colEnds.findIndex(end => end <= it.s);
    if (col === -1) { col = colEnds.length; colEnds.push(0); }
    colEnds[col] = it.e;
    it.col = col;
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.e);
  }
  finalize();
  return items;
}

// 產生一天的時間軸行程 HTML(含並排)
function timedEventsHtml(occs, d) {
  const items = occs.map(o => {
    const s = o.start < startOfDay(d) ? startOfDay(d) : o.start;
    const e = o.end > endOfDay(d) ? endOfDay(d) : o.end;
    return { o, s: s.getTime(), e: Math.max(e.getTime(), s.getTime() + 20 * 60000) };
  });
  layoutTimed(items);
  let html = '';
  for (const it of items) {
    const s = new Date(it.s);
    const top = (s.getHours() + s.getMinutes() / 60) * HOUR_H;
    const height = Math.max(20, ((it.e - it.s) / 3600000) * HOUR_H - 2);
    const w = 100 / it.total;
    const timeLabel = sameDay(it.o.start, it.o.end)
      ? `${fmtHM(it.o.start)}${it.total > 2 ? '' : ' - ' + fmtHM(it.o.end)}`
      : fmtHM(it.o.start);
    html += `<div class="tl-event" data-id="${it.o.ev.id}" data-occ="${it.o.start.getTime()}" style="top:${top}px;height:${height}px;left:calc(${it.col * w}% + 2px);width:calc(${w}% - 5px);background:${evColor(it.o.ev)}"><b>${esc(it.o.ev.title)}</b><span class="tl-time">${timeLabel}</span></div>`;
  }
  return html;
}

// ── 年檢視:12 個迷你月曆,有行程的日期標小點 ──
function renderYear() {
  const year = cursor.getFullYear();
  const yearStart = new Date(year, 0, 1);
  const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);
  const occs = occurrencesInRange(yearStart, yearEnd);
  const eventDays = new Set();
  for (const o of occs) {
    let d = startOfDay(o.start);
    const endD = startOfDay(o.end);
    for (let guard = 0; d <= endD && guard < 400; guard++) { eventDays.add(fmtYMD(d)); d = addDays(d, 1); }
  }
  const today = new Date();
  let html = '';
  for (let m = 0; m < 12; m++) {
    const first = new Date(year, m, 1);
    const leading = first.getDay();
    const daysInMonth = new Date(year, m + 1, 0).getDate();
    const totalCells = Math.ceil((leading + daysInMonth) / 7) * 7;
    let cellsHtml = '';
    for (let i = 0; i < totalCells; i++) {
      const dayNum = i - leading + 1;
      if (dayNum < 1 || dayNum > daysInMonth) { cellsHtml += `<span class="ymcell empty"></span>`; continue; }
      const d = new Date(year, m, dayNum);
      const ymd = fmtYMD(d);
      const cls = ['ymcell'];
      if (sameDay(d, today)) cls.push('today');
      if (eventDays.has(ymd)) cls.push('has-ev');
      if (d.getDay() === 0) cls.push('sun');
      if (d.getDay() === 6) cls.push('sat');
      if (HOLIDAYS[ymd]) cls.push('holiday');
      cellsHtml += `<span class="${cls.join(' ')}" data-date="${ymd}" title="${HOLIDAYS[ymd] ? esc(HOLIDAYS[ymd]) : ''}">${dayNum}</span>`;
    }
    html += `<div class="year-month">
      <div class="year-month-title">${m + 1}月</div>
      <div class="year-month-grid">${cellsHtml}</div>
    </div>`;
  }
  $('yearGrid').innerHTML = html;
  $('yearGrid').querySelectorAll('.ymcell[data-date]').forEach(c => {
    c.onclick = () => {
      const [y, m, dd] = c.dataset.date.split('-').map(Number);
      cursor = new Date(y, m - 1, 1);
      selectedDay = new Date(y, m - 1, dd);
      setView('month');
    };
  });
}

// ── 週檢視(垂直時間軸) ──
function renderWeek() {
  const weekStart = startOfWeek(cursor);
  const today = new Date();
  const occs = occurrencesInRange(weekStart, endOfDay(addDays(weekStart, 6)));

  // 全天行程列
  const alldayOccs = occs.filter(o => o.ev.allDay);
  $('weekAllday').innerHTML = alldayOccs.length
    ? `<span class="allday-label">全天</span>` + alldayOccs.map(o =>
        `<span class="allday-chip" data-id="${o.ev.id}" data-occ="${o.start.getTime()}" style="background:${evColor(o.ev)}">${o.start.getMonth() + 1}/${o.start.getDate()} ${esc(o.ev.title)}</span>`).join('')
    : '';

  // 時間欄
  let gutter = '<div class="time-gutter"><div style="height:52px"></div><div style="position:relative;height:' + (24 * HOUR_H) + 'px">';
  for (let h = 1; h < 24; h++) gutter += `<span class="time-label" style="top:${h * HOUR_H}px">${h}:00</span>`;
  gutter += '</div></div>';

  let cols = '';
  for (let i = 0; i < 7; i++) {
    const d = addDays(weekStart, i);
    const isToday = sameDay(d, today);
    let lines = '';
    for (let h = 1; h < 24; h++) lines += `<div class="hour-line" style="top:${h * HOUR_H}px"></div>`;

    const dayOccs = occs.filter(o => !o.ev.allDay && o.start <= endOfDay(d) && o.end >= startOfDay(d));
    const evHtml = timedEventsHtml(dayOccs, d);

    let nowLine = '';
    if (isToday) {
      const top = (today.getHours() + today.getMinutes() / 60) * HOUR_H;
      nowLine = `<div class="now-line" style="top:${top}px"></div>`;
    }

    const wkCls = d.getDay() === 0 ? 'sun-col' : d.getDay() === 6 ? 'sat-col' : '';
    cols += `<div class="wcol ${isToday ? 'today-col' : wkCls}">
      <div class="wcol-head ${isToday ? 'today' : ''}" data-date="${fmtYMD(d)}">${WEEKDAYS[d.getDay()]}<b>${d.getDate()}</b></div>
      <div class="tl-body" data-date="${fmtYMD(d)}" style="position:relative;height:${24 * HOUR_H}px">${lines}${evHtml}${nowLine}</div>
    </div>`;
  }
  $('weekGrid').innerHTML = gutter + cols;

  $('weekGrid').querySelectorAll('.tl-event, .allday-chip').forEach(el => {
    el.onclick = () => showDetail(el.dataset.id, +el.dataset.occ);
  });
  $('weekAllday').querySelectorAll('.allday-chip').forEach(el => {
    el.onclick = () => showDetail(el.dataset.id, +el.dataset.occ);
  });
  $('weekGrid').querySelectorAll('.wcol-head').forEach(el => {
    el.onclick = () => {
      const [y, m, dd] = el.dataset.date.split('-').map(Number);
      cursor = new Date(y, m - 1, dd);
      selectedDay = new Date(cursor);
      setView('day');
    };
  });
  bindEmptySlotTap($('weekGrid'));
  bindDragReschedule($('weekGrid'));

  // 捲到早上 7 點,並水平捲到目前檢視的日子
  requestAnimationFrame(() => {
    const sc = $('weekScroll');
    sc.scrollTop = 7 * HOUR_H;
    const focusIdx = Math.round((startOfDay(cursor) - weekStart) / 86400000);
    const col = sc.querySelectorAll('.wcol')[focusIdx];
    if (col && col.offsetLeft + col.offsetWidth > sc.clientWidth + sc.scrollLeft) {
      sc.scrollLeft = col.offsetLeft - 44;
    }
  });
}

// ── 日檢視 ──
function renderDay() {
  const d = cursor;
  const today = new Date();
  const occs = occurrencesOnDay(d);

  const alldayOccs = occs.filter(o => o.ev.allDay);
  $('dayAllday').innerHTML = alldayOccs.length
    ? `<span class="allday-label">全天</span>` + alldayOccs.map(o =>
        `<span class="allday-chip" data-id="${o.ev.id}" data-occ="${o.start.getTime()}" style="background:${evColor(o.ev)}">${esc(o.ev.title)}</span>`).join('')
    : '';

  let lines = '';
  for (let h = 1; h < 24; h++) {
    lines += `<div class="hour-line" style="top:${h * HOUR_H}px"></div><span class="time-label" style="top:${h * HOUR_H}px;left:2px;right:auto">${h}:00</span>`;
  }

  const evHtml = timedEventsHtml(occs.filter(o => !o.ev.allDay), d);

  let nowLine = '';
  if (sameDay(d, today)) {
    const top = (today.getHours() + today.getMinutes() / 60) * HOUR_H;
    nowLine = `<div class="now-line" style="top:${top}px;left:44px"></div>`;
  }

  $('dayGrid').innerHTML = `<div style="position:relative;height:${24 * HOUR_H}px;margin-right:8px">${lines}
    <div class="tl-body" data-date="${fmtYMD(d)}" style="position:absolute;left:52px;right:0;top:0;height:100%">${evHtml}</div>${nowLine}</div>`;
  $('dayGrid').querySelectorAll('.tl-event').forEach(el => { el.onclick = () => showDetail(el.dataset.id, +el.dataset.occ); });
  $('dayAllday').querySelectorAll('.allday-chip').forEach(el => { el.onclick = () => showDetail(el.dataset.id, +el.dataset.occ); });
  bindEmptySlotTap($('dayGrid'));
  bindDragReschedule($('dayGrid'));
  requestAnimationFrame(() => { $('dayScroll').scrollTop = 7 * HOUR_H; });
}

// 點時間軸空白處 → 新增該時段行程
function bindEmptySlotTap(root) {
  root.querySelectorAll('.tl-body').forEach(body => {
    body.onclick = (e) => {
      if (e.target !== body && !e.target.classList.contains('hour-line')) return;
      const rect = body.getBoundingClientRect();
      const hour = Math.min(23, Math.max(0, Math.floor((e.clientY - rect.top) / HOUR_H)));
      const [y, m, dd] = body.dataset.date.split('-').map(Number);
      openEventForm(null, { date: new Date(y, m - 1, dd), hour });
    };
  });
}

// 長按拖曳行程改變時間(週/日檢視,同一天內垂直拖動,15 分鐘為單位)
function bindDragReschedule(root) {
  const LONG_PRESS_MS = 350;
  const MOVE_CANCEL_PX = 8;
  const SNAP_PX = HOUR_H / 4; // 15 分鐘

  root.querySelectorAll('.tl-event').forEach(el => {
    const body = el.closest('.tl-body');
    if (!body) return;
    let timer = null, dragging = false, startY = 0, startTop = 0, moved = false, justDragged = false;

    const endDrag = () => {
      clearTimeout(timer);
      timer = null;
      if (dragging) {
        el.classList.remove('dragging');
        const badge = document.getElementById('dragTimeBadge');
        if (badge) badge.remove();
      }
      dragging = false;
    };

    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      startY = e.touches[0].clientY;
      startTop = parseFloat(el.style.top) || 0;
      moved = false;
      timer = setTimeout(() => {
        dragging = true;
        el.classList.add('dragging');
        if (navigator.vibrate) navigator.vibrate(15);
      }, LONG_PRESS_MS);
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
      const dy = e.touches[0].clientY - startY;
      if (!dragging) {
        if (Math.abs(dy) > MOVE_CANCEL_PX) { clearTimeout(timer); timer = null; }
        return;
      }
      e.preventDefault();
      moved = true;
      let newTop = startTop + dy;
      newTop = Math.round(newTop / SNAP_PX) * SNAP_PX;
      newTop = Math.max(0, Math.min(body.offsetHeight - el.offsetHeight, newTop));
      el.style.top = newTop + 'px';
      const mins = Math.round(newTop / HOUR_H * 60);
      let badge = document.getElementById('dragTimeBadge');
      if (!badge) {
        badge = document.createElement('div');
        badge.id = 'dragTimeBadge';
        badge.className = 'drag-time-badge';
        document.body.appendChild(badge);
      }
      badge.textContent = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
      const rect = el.getBoundingClientRect();
      badge.style.left = Math.min(window.innerWidth - 60, rect.right + 8) + 'px';
      badge.style.top = rect.top + 'px';
    }, { passive: false });

    el.addEventListener('touchend', async () => {
      const wasDragging = dragging, wasMoved = moved;
      justDragged = wasDragging && wasMoved;
      endDrag();
      if (!wasDragging || !wasMoved) return;
      const newTop = parseFloat(el.style.top);
      const newMinutesOfDay = Math.round(newTop / HOUR_H * 60);
      await rescheduleEvent(el.dataset.id, +el.dataset.occ, newMinutesOfDay);
    });
    el.addEventListener('touchcancel', endDrag);

    // 拖曳結束後緊接著的那次 click 要吃掉,避免誤開詳情頁
    el.addEventListener('click', (e) => {
      if (justDragged) { e.preventDefault(); e.stopImmediatePropagation(); justDragged = false; }
    }, true);
  });
}

async function rescheduleEvent(id, occMs, newMinutesOfDay) {
  const ev = events.find(e => e.id === id);
  if (!ev) { render(); return; }
  const durMs = new Date(ev.end) - new Date(ev.start);
  const oldStart = new Date(occMs);
  const newStart = new Date(oldStart);
  newStart.setHours(Math.floor(newMinutesOfDay / 60), newMinutesOfDay % 60, 0, 0);
  if (newStart.getTime() === oldStart.getTime()) { render(); return; }
  const newEnd = new Date(newStart.getTime() + durMs);

  const isRepeating = ev.repeat && ev.repeat !== 'none';
  if (isRepeating) {
    const scope = await choose('這是重複行程', ['只改這一次', '改變所有重複的時間']);
    if (!scope) { render(); return; }
    if (scope === '只改這一次') {
      const orig = { ...ev, exdates: [...(ev.exdates || []), fmtYMD(oldStart)], updatedAt: Date.now() };
      const single = {
        id: db.uid(), calendarId: ev.calendarId, title: ev.title, allDay: false,
        start: newStart.toISOString(), end: newEnd.toISOString(),
        repeat: 'none', exdates: [], reminder: ev.reminder, reminder2: ev.reminder2 ?? null,
        url: ev.url || '', notes: ev.notes || '', photos: ev.photos || [],
        createdBy: ev.createdBy || sync.getUid(), attendees: ev.attendees || [],
        deleted: false, updatedAt: Date.now(),
      };
      await db.put('events', orig);
      await db.put('events', single);
      events = await db.getAll('events');
      sync.pushEvent(orig);
      sync.pushEvent(single);
      toast('已調整這一次的時間 ✅');
    } else {
      const origStart = new Date(ev.start);
      origStart.setHours(newStart.getHours(), newStart.getMinutes(), 0, 0);
      const origEnd = new Date(origStart.getTime() + durMs);
      const updated = { ...ev, start: origStart.toISOString(), end: origEnd.toISOString(), updatedAt: Date.now() };
      await db.put('events', updated);
      events = await db.getAll('events');
      sync.pushEvent(updated);
      toast('已調整所有重複的時間 ✅');
    }
  } else {
    const updated = { ...ev, start: newStart.toISOString(), end: newEnd.toISOString(), updatedAt: Date.now() };
    await db.put('events', updated);
    events = await db.getAll('events');
    sync.pushEvent(updated);
    toast('時間已更新 ✅');
  }
  render();
}

// ── 檢視切換 ──
function setView(v) {
  view = v;
  document.querySelectorAll('.view-tab').forEach(t => t.classList.toggle('active', t.dataset.view === v));
  document.querySelectorAll('.view').forEach(s => s.classList.remove('active'));
  $('view' + v[0].toUpperCase() + v.slice(1)).classList.add('active');
  render();
}

function navigate(dir) {
  if (view === 'month') { cursor = new Date(cursor.getFullYear(), cursor.getMonth() + dir, 1); }
  else if (view === 'week') { cursor = addDays(cursor, dir * 7); }
  else if (view === 'year') { cursor = new Date(cursor.getFullYear() + dir, cursor.getMonth(), 1); }
  else { cursor = addDays(cursor, dir); selectedDay = new Date(cursor); }
  render();
}

// ── 通用選項對話框 ──
function choose(title, options) {
  return new Promise(resolve => {
    const bd = document.createElement('div');
    bd.className = 'sheet-backdrop open';
    bd.style.zIndex = '150';
    bd.innerHTML = `<div class="sheet sheet-auto"><div class="sheet-handle"></div><div class="sheet-body">
      <div style="text-align:center;font-weight:700;margin-bottom:12px">${esc(title)}</div>
      ${options.map((o, i) => `<button class="outline-btn" data-i="${i}">${esc(o)}</button>`).join('')}
    </div></div>`;
    document.body.appendChild(bd);
    bd.querySelectorAll('.outline-btn').forEach(b => b.onclick = () => { bd.remove(); resolve(options[+b.dataset.i]); });
    bd.addEventListener('click', e => { if (e.target === bd) { bd.remove(); resolve(null); } });
  });
}

// ── 行程詳情 ──
function closeDetail() {
  if (unsubDetailComments) { unsubDetailComments(); unsubDetailComments = null; }
  $('detailBackdrop').classList.remove('open');
}

function renderComments(comments) {
  const list = $('commentsList');
  if (!list) return; // 詳情可能已經關閉
  const myUid = sync.getUid();
  list.innerHTML = comments.length ? comments.map(c => `
    <div class="comment-row">
      <div class="comment-avatar">${esc((c.name || '?').slice(0, 1))}</div>
      <div class="comment-body">
        <div class="comment-name">${esc(c.name || '家人')}</div>
        ${c.text ? `<div class="comment-text">${esc(c.text)}</div>` : ''}
        ${c.image ? `<img class="comment-img" src="${c.image}" alt="留言照片">` : ''}
      </div>
      ${c.uid === myUid ? `<button class="comment-del" data-id="${c.id}">✕</button>` : ''}
    </div>`).join('') : '<div class="empty-hint" style="padding:6px 0">還沒有留言,說句話吧</div>';
  list.querySelectorAll('.comment-img').forEach(img => { img.onclick = () => openLightbox(img.src); });
}

async function showDetail(id, occMs) {
  const ev = events.find(e => e.id === id);
  if (!ev) return;
  closeDetail();
  const cal = calById(ev.calendarId);
  const durMs = new Date(ev.end) - new Date(ev.start);
  const s = occMs ? new Date(occMs) : new Date(ev.start);
  const e = occMs ? new Date(occMs + durMs) : new Date(ev.end);
  const timeStr = ev.allDay
    ? `${s.getMonth() + 1}月${s.getDate()}日` + (sameDay(s, e) ? '' : ` - ${e.getMonth() + 1}月${e.getDate()}日`) + ' · 全天'
    : `${s.getMonth() + 1}月${s.getDate()}日 ${fmtHM(s)} - ` + (sameDay(s, e) ? '' : `${e.getMonth() + 1}月${e.getDate()}日 `) + fmtHM(e);
  let repeatStr = '';
  if (ev.repeat === 'weekday') repeatStr = '每個工作日重複';
  else if (ev.repeat === 'weekly' && ev.byDay && ev.byDay.length) {
    const names = [...ev.byDay].sort((a, b) => a - b).map(w => WEEKDAYS[w]).join('、');
    repeatStr = (ev.interval > 1 ? `每${ev.interval}週重複(${names})` : `每週重複(${names})`);
  } else if (ev.repeat && ev.repeat !== 'none') {
    const unit = REPEAT_UNIT_LABEL[ev.repeat] || '';
    repeatStr = ev.interval > 1 ? `每${ev.interval}${unit}重複` : { daily: '每天重複', weekly: '每週重複', monthly: '每月重複', yearly: '每年重複' }[ev.repeat] || '';
  }
  if (repeatStr && ev.repeatUntil) {
    const u = new Date(ev.repeatUntil);
    repeatStr += `,至${u.getFullYear()}/${u.getMonth() + 1}/${u.getDate()}`;
  }

  let photosHtml = '';
  if (ev.photos && ev.photos.length) {
    const items = [];
    for (const pid of ev.photos) {
      const p = await db.get('photos', pid);
      if (!p) continue;
      if (isImageAttachment(p)) items.push(`<img src="${p.data}" alt="照片" data-pid="${p.id}">`);
      else items.push(`<a class="link-row" href="#" data-file-pid="${p.id}">📄 <span>${esc(p.name || '檔案')}</span></a>`);
    }
    if (items.length) photosHtml = `<div class="detail-photos">${items.join('')}</div>`;
  }
  const urlHtml = ev.url ? `<a class="link-row" href="${esc(ev.url)}" target="_blank" rel="noopener">🔗 <span>${esc(ev.url)}</span></a>` : '';
  const locationHtml = ev.location ? `<a class="link-row" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(ev.location)}" target="_blank" rel="noopener">📍 <span>${esc(ev.location)}</span></a>` : '';

  const cloudOn = sync.cloudActive();
  const myUid = sync.getUid();
  const attendees = ev.attendees || [];
  const iAmIn = myUid && attendees.includes(myUid);
  const creatorHtml = (cloudOn && ev.createdBy) ? `<div class="detail-meta">由 ${esc(sync.getMemberName(ev.createdBy))} 建立</div>` : '';
  const attendeeHtml = cloudOn ? `
    <div class="attendee-chips">
      ${attendees.map(uid => `<span class="attendee-chip">${esc(sync.getMemberName(uid))}</span>`).join('')}
      <button class="attendee-toggle ${iAmIn ? 'joined' : ''}" id="btnToggleAttend">${iAmIn ? '✓ 我會參加' : '＋ 我要參加'}</button>
    </div>` : '';
  const evTags = (ev.tagIds || []).map(id => personTags.find(t => t.id === id)).filter(t => t && !t.deleted);
  const tagChipsHtml = evTags.length ? `
    <div class="attendee-chips">
      ${evTags.map(t => `<span class="attendee-chip" style="background:${t.color}22;color:${t.color}">${esc(t.name)}</span>`).join('')}
    </div>` : '';
  const commentsHtml = cloudOn ? `
    <div class="comments-section">
      <div class="comments-title">💬 留言</div>
      <div id="commentsList"></div>
      <div class="comment-input-row">
        <label class="comment-attach" title="傳照片">📷<input type="file" id="commentPhotoInput" accept="image/*" hidden></label>
        <input type="text" id="commentInput" placeholder="寫留言…">
        <button class="comment-send" id="btnCommentSend">➤</button>
      </div>
    </div>` : '';

  $('detailBody').innerHTML = `
    <div class="detail-title">${esc(ev.title)}<span class="detail-cal" style="background:${cal.color}">${esc(cal.name)}</span></div>
    <div class="detail-time">${timeStr}${repeatStr ? ' · 🔁 ' + repeatStr : ''}${ev.reminder !== null && ev.reminder !== undefined && ev.reminder !== '' ? ' · 🔔 ' + reminderLabel(Number(ev.reminder), !!ev.allDay) : ''}</div>
    ${creatorHtml}
    ${locationHtml}
    ${urlHtml}
    ${ev.notes ? `<div class="detail-notes">${esc(ev.notes)}</div>` : ''}
    ${photosHtml}
    ${tagChipsHtml}
    ${attendeeHtml}
    <div class="detail-actions">
      <button class="detail-delete" id="btnDetailDelete" title="刪除行程">🗑️</button>
      <button class="detail-close" id="btnDetailClose">關閉</button>
      <button class="detail-dup" id="btnDetailDup">複製</button>
      <button class="detail-edit" id="btnDetailEdit">編輯</button>
    </div>
    ${commentsHtml}`;
  $('detailBackdrop').classList.add('open');
  $('detailBody').querySelectorAll('.detail-photos img').forEach(img => {
    img.onclick = () => openLightbox(img.src);
  });
  $('detailBody').querySelectorAll('[data-file-pid]').forEach(a => {
    a.onclick = async (e2) => {
      e2.preventDefault();
      const p = await db.get('photos', a.dataset.filePid);
      if (p) openAttachmentFile(p);
    };
  });
  $('btnDetailClose').onclick = closeDetail;
  $('btnDetailDelete').onclick = () => deleteEvent(ev, occMs);
  $('btnDetailEdit').onclick = () => {
    closeDetail();
    openEventForm(ev, null, occMs);
  };
  $('btnDetailDup').onclick = () => {
    closeDetail();
    openCopyDatesPicker(ev, s, e);
  };

  if (cloudOn) {
    $('btnToggleAttend').onclick = async () => {
      const idx = attendees.indexOf(myUid);
      if (idx === -1) attendees.push(myUid); else attendees.splice(idx, 1);
      const updated = { ...ev, attendees: [...attendees], updatedAt: Date.now() };
      await db.put('events', updated);
      events = await db.getAll('events');
      sync.pushEvent(updated);
      showDetail(id, occMs);
    };
    unsubDetailComments = sync.listenComments(ev.id, renderComments);
    const sendComment = () => {
      const text = $('commentInput').value.trim();
      if (!text) return;
      sync.postComment(ev.id, text);
      $('commentInput').value = '';
    };
    $('btnCommentSend').onclick = sendComment;
    $('commentInput').onkeydown = (e2) => { if (e2.key === 'Enter') sendComment(); };
    // 選了照片就直接送出(連同輸入框裡已打的字),跟聊天 App 一樣
    $('commentPhotoInput').onchange = async (e2) => {
      const f = e2.target.files[0];
      e2.target.value = '';
      if (!f) return;
      try {
        let data = await compressImage(f);
        if (data.length > PHOTO_MAX_BASE64) data = await compressImage(f, 800, 0.6);
        if (data.length > PHOTO_MAX_BASE64) { toast('照片太大,傳不上去'); return; }
        toast('照片傳送中…');
        await sync.postComment(ev.id, $('commentInput').value.trim(), data);
        $('commentInput').value = '';
      } catch { toast('照片傳送失敗'); }
    };
    $('commentsList').addEventListener('click', (e2) => {
      const btn = e2.target.closest('.comment-del');
      if (btn) sync.deleteComment(ev.id, btn.dataset.id);
    });
  }
}

// ── 行程表單 ──
// prefillData:複製行程用,帶入原行程內容但視為全新行程(editingEvent 維持 null)
async function openEventForm(ev = null, preset = null, occMs = null, prefillData = null) {
  editingEvent = ev;
  editingOccStart = occMs;
  editingPhotos = [];
  $('eventSheetTitle').textContent = ev ? '編輯行程' : (prefillData ? '複製行程' : '新增行程');
  $('btnEventDelete').hidden = !ev;

  const activeCals = calendars.filter(c => !c.deleted);
  const base = ev || prefillData || {};
  const defCalId = base.calendarId || (activeCals[0] && activeCals[0].id);

  // 顏色的自動建議跟著「參加者標籤」「行事曆」的選擇即時更新(還沒手動點過顏色時才會自動跟)
  const currentTagIds = () => [...$('evTagPicker').querySelectorAll('.cal-opt.sel')].map(o => o.dataset.id);
  const currentCalId = () => ($('calPicker').querySelector('.cal-opt.sel') || {}).dataset?.id;
  const updateColorSuggestion = () => {
    if (!colorAutoMode) return;
    const { color } = resolveAutoColor(currentTagIds(), currentCalId());
    $('colorPicker').querySelectorAll('.color-swatch').forEach(x =>
      x.classList.toggle('sel', x.dataset.color === color));
  };

  $('calPicker').innerHTML = activeCals.map(c =>
    `<span class="cal-opt ${c.id === defCalId ? 'sel' : ''}" data-id="${c.id}"><span class="cal-dot" style="background:${c.color}"></span>${esc(c.name)}</span>`).join('');
  $('calPicker').querySelectorAll('.cal-opt').forEach(o => {
    o.onclick = () => {
      $('calPicker').querySelectorAll('.cal-opt').forEach(x => x.classList.remove('sel'));
      o.classList.add('sel');
      updateColorSuggestion();
    };
  });

  const activeTags = personTags.filter(t => !t.deleted);
  $('tagPickerRow').hidden = !activeTags.length;
  const baseTagIds = base.tagIds || [];
  $('evTagPicker').innerHTML = activeTags.map(t =>
    `<span class="cal-opt ${baseTagIds.includes(t.id) ? 'sel' : ''}" data-id="${t.id}"><span class="cal-dot" style="background:${t.color}"></span>${esc(t.name)}</span>`).join('');
  $('evTagPicker').querySelectorAll('.cal-opt').forEach(o => {
    o.onclick = () => { o.classList.toggle('sel'); updateColorSuggestion(); };
  });

  // 新行程/還沒手動選過顏色時:標籤優先,其次家庭/工作/個人的行事曆顏色,都沒有就隨機給一個不撞色的顏色
  colorAutoMode = !base.color;
  const initialColor = base.color || resolveAutoColor(baseTagIds, defCalId).color;
  $('colorPicker').innerHTML = PALETTE.map(c =>
    `<span class="color-swatch ${c === initialColor ? 'sel' : ''}" data-color="${c}" style="background:${c}"></span>`).join('');
  $('colorPicker').querySelectorAll('.color-swatch').forEach(o => {
    o.onclick = () => {
      colorAutoMode = false;
      $('colorPicker').querySelectorAll('.color-swatch').forEach(x => x.classList.remove('sel'));
      o.classList.add('sel');
    };
  });

  $('evTitle').value = base.title || '';
  $('evAllDay').checked = !!base.allDay;

  let s, e;
  if (ev && occMs && ev.repeat && ev.repeat !== 'none') {
    // 編輯重複行程的其中一次:表單顯示該次的日期
    const durMs = new Date(ev.end) - new Date(ev.start);
    s = new Date(occMs); e = new Date(occMs + durMs);
  } else if (ev) { s = new Date(ev.start); e = new Date(ev.end); }
  else if (prefillData) { s = new Date(prefillData.start); e = new Date(prefillData.end); }
  else {
    s = new Date((preset && preset.date) || selectedDay);
    if (preset && preset.hour !== undefined) s.setHours(preset.hour, 0, 0, 0);
    else { const now = new Date(); s.setHours(now.getHours() + 1, 0, 0, 0); }
    e = new Date(s.getTime() + 3600000);
  }
  $('evStartDate').value = fmtYMD(s);
  $('evStartTime').value = fmtHM(s);
  $('evEndDate').value = fmtYMD(e);
  $('evEndTime').value = fmtHM(e);
  toggleTimeInputs();

  $('evRepeat').value = base.repeat || 'none';
  $('evRepeatUntil').value = base.repeatUntil || '';
  $('evRepeatInterval').value = base.interval || 1;
  $('weekdayPicker').querySelectorAll('.wd-opt').forEach(o => {
    o.classList.toggle('sel', (base.byDay || []).includes(+o.dataset.wd));
  });
  updateRepeatRowsUI();
  fillReminderSelect('evReminder', !!base.allDay);
  fillReminderSelect('evReminder2', !!base.allDay);
  setReminderValue('evReminder', base.reminder === '' ? null : base.reminder, !!base.allDay);
  const hasReminder2 = base.reminder2 !== null && base.reminder2 !== undefined;
  setReminderValue('evReminder2', hasReminder2 ? base.reminder2 : null, !!base.allDay);
  $('reminder2Row').hidden = !hasReminder2;
  $('btnAddReminder2').hidden = hasReminder2;
  $('evLocation').value = base.location || '';
  $('locResults').hidden = true;
  $('locResults').innerHTML = '';
  $('evUrl').value = base.url || '';
  $('evNotes').value = base.notes || '';

  if (base.photos) {
    for (const pid of base.photos) {
      const p = await db.get('photos', pid);
      if (p) editingPhotos.push(p);
    }
  }
  renderPhotoStrip();

  $('eventSheetBackdrop').classList.add('open');
  if (!ev) setTimeout(() => $('evTitle').focus(), 250);
}

function toggleTimeInputs() {
  const allDay = $('evAllDay').checked;
  $('evStartTime').style.display = allDay ? 'none' : '';
  $('evEndTime').style.display = allDay ? 'none' : '';
  // 整天 / 非整天的提醒選項不同;切換時盡量保留原本的選擇,沒有對應的就換成該模式的預設值
  for (const id of ['evReminder', 'evReminder2']) {
    const prev = $(id).value;
    fillReminderSelect(id, allDay);
    setReminderValue(id, prev === '' ? null : (reminderOpts(allDay).some(([v]) => String(v) === prev) ? Number(prev) : (allDay ? -540 : 10)), allDay);
  }
}

// ── 提醒選項 ──
// 數值 = 行程開始前幾分鐘。整天行程以「當天 00:00」為開始時間,所以負數代表當天幾點(-540 = 當天 09:00)
const REMINDER_OPTS_TIMED = [[0, '準時'], [5, '5 分鐘前'], [10, '10 分鐘前'], [15, '15 分鐘前'], [30, '30 分鐘前'],
  [60, '1 小時前'], [120, '2 小時前'], [180, '3 小時前'], [1440, '1 天前'], [2880, '2 天前'], [10080, '1 週前']];
const REMINDER_OPTS_ALLDAY = [[-420, '當天 早上 7:00'], [-540, '當天 早上 9:00'], [240, '前一天 晚上 8:00'],
  [900, '前一天 早上 9:00'], [2340, '2 天前 早上 9:00'], [9540, '1 週前 早上 9:00']];
function reminderOpts(allDay) { return allDay ? REMINDER_OPTS_ALLDAY : REMINDER_OPTS_TIMED; }
function reminderLabel(mins, allDay) {
  const hit = reminderOpts(allDay).find(([v]) => v === mins);
  if (hit) return hit[1];
  if (allDay) { // 舊資料或其他數值:換算成「哪一天幾點」
    const t = -mins, dayOff = Math.floor(t / 1440), m = t - dayOff * 1440;
    const day = dayOff === 0 ? '當天' : dayOff === -1 ? '前一天' : `${-dayOff} 天前`;
    return `${day} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }
  if (mins % 1440 === 0) return `${mins / 1440} 天前`;
  if (mins % 60 === 0) return `${mins / 60} 小時前`;
  return `${mins} 分鐘前`;
}
function fillReminderSelect(id, allDay) {
  $(id).innerHTML = '<option value="">不提醒</option>' +
    reminderOpts(allDay).map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
}
function setReminderValue(id, mins, allDay) {
  const sel = $(id);
  if (mins === null || mins === undefined) { sel.value = ''; return; }
  if (![...sel.options].some(o => o.value === String(mins))) {
    sel.insertAdjacentHTML('beforeend', `<option value="${mins}">${reminderLabel(mins, allDay)}</option>`);
  }
  sel.value = String(mins);
}

const REPEAT_UNIT_LABEL = { daily: '天', weekly: '週', monthly: '月', yearly: '年' };
function updateRepeatRowsUI() {
  const val = $('evRepeat').value;
  $('repeatUntilRow').hidden = val === 'none';
  $('repeatIntervalRow').hidden = !REPEAT_UNIT_LABEL[val];
  if (REPEAT_UNIT_LABEL[val]) $('repeatIntervalUnit').textContent = REPEAT_UNIT_LABEL[val];
  $('repeatByDayRow').hidden = val !== 'weekly';
}

// 地點搜尋:用 OpenStreetMap 的 Nominatim(免費、不用 API 金鑰),按搜尋才查一次,不做即時 autocomplete(符合它的使用規範)
let locSearchSeq = 0;
async function searchLocation() {
  const q = $('evLocation').value.trim();
  const box = $('locResults');
  if (!q) { box.hidden = true; box.innerHTML = ''; return; }
  const seq = ++locSearchSeq;
  box.hidden = false;
  box.innerHTML = `<div class="loc-result-empty">搜尋中…</div>`;
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=tw&accept-language=zh-TW&limit=6&q=${encodeURIComponent(q)}`;
    const resp = await fetch(url);
    const results = await resp.json();
    if (seq !== locSearchSeq) return; // 使用者已經又搜了下一次,這次結果過期不要顯示
    if (!results.length) {
      box.innerHTML = `<div class="loc-result-empty">找不到符合的地點</div>`;
      return;
    }
    box.innerHTML = results.map((r, i) =>
      `<div class="loc-result-item" data-i="${i}">${esc(r.display_name)}</div>`).join('')
      + `<div class="loc-attrib">地點資料來源:OpenStreetMap</div>`;
    box.querySelectorAll('.loc-result-item').forEach(el => {
      el.onclick = () => {
        $('evLocation').value = results[+el.dataset.i].display_name;
        box.hidden = true;
        box.innerHTML = '';
      };
    });
  } catch (e) {
    if (seq !== locSearchSeq) return;
    box.innerHTML = `<div class="loc-result-empty">搜尋失敗,請檢查網路</div>`;
  }
}

// 詳情頁的照片點了全螢幕放大;再點一下照片可切換 2 倍放大(可拖曳看細節),點背景/✕/往下滑關閉
function openLightbox(src) {
  const lb = $('lightbox');
  const img = $('lightboxImg');
  img.src = src;
  lb.classList.remove('zoomed');
  lb.hidden = false;
  $('lightboxScroll').scrollTo(0, 0);
}
function closeLightbox() {
  $('lightbox').hidden = true;
  $('lightboxImg').src = '';
}

// 非圖片附件(PDF 等):data URL 在 iPhone 上不能直接用連結開,先轉成 Blob 再開新分頁
function openAttachmentFile(p) {
  try {
    const [meta, b64] = p.data.split(',');
    const mime = (meta.match(/data:([^;]+)/) || [])[1] || p.type || 'application/octet-stream';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const w = window.open(url, '_blank');
    if (!w) location.href = url;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch {
    toast('這個附件無法開啟');
  }
}

function isImageAttachment(p) {
  return p.type ? p.type.startsWith('image/') : p.data.startsWith('data:image');
}
function fileIcon(name) {
  const ext = (name || '').split('.').pop().toLowerCase();
  if (ext === 'pdf') return '📕';
  if (['doc', 'docx'].includes(ext)) return '📘';
  if (['xls', 'xlsx'].includes(ext)) return '📗';
  if (['zip', 'rar', '7z'].includes(ext)) return '🗜️';
  return '📄';
}

function renderPhotoStrip() {
  const strip = $('photoStrip');
  strip.querySelectorAll('.photo-wrap').forEach(x => x.remove());
  const addBtn = strip.querySelector('.photo-add');
  for (const p of editingPhotos) {
    const wrap = document.createElement('div');
    wrap.className = 'photo-wrap';
    const inner = isImageAttachment(p)
      ? `<img class="photo-thumb" src="${p.data}">`
      : `<div class="file-thumb">${fileIcon(p.name)}<span>${esc(p.name || '檔案')}</span></div>`;
    wrap.innerHTML = `${inner}<button class="photo-del">✕</button>`;
    const thumb = wrap.querySelector('.photo-thumb');
    if (thumb) thumb.onclick = () => openLightbox(p.data);
    wrap.querySelector('.photo-del').onclick = () => {
      editingPhotos = editingPhotos.filter(x => x.id !== p.id);
      renderPhotoStrip();
    };
    strip.insertBefore(wrap, addBtn);
  }
}

// 照片壓縮:縮到長邊 1280px 的 JPEG
function compressImage(file, MAX = 1280, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width: w, height: h } = img;
      if (Math.max(w, h) > MAX) { const r = MAX / Math.max(w, h); w = Math.round(w * r); h = Math.round(h * r); }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = reject;
    img.src = url;
  });
}

// 非圖片檔案直接讀成 data URL(不壓縮)
function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

async function saveEvent() {
  const title = $('evTitle').value.trim();
  if (!title) { toast('請輸入標題'); return; }
  const selCal = $('calPicker').querySelector('.cal-opt.sel');
  const calendarId = selCal ? selCal.dataset.id : calendars[0].id;
  const allDay = $('evAllDay').checked;

  const s = new Date(`${$('evStartDate').value}T${allDay ? '00:00' : $('evStartTime').value || '00:00'}`);
  let e = new Date(`${$('evEndDate').value}T${allDay ? '23:59' : $('evEndTime').value || '00:00'}`);
  if (isNaN(s) || isNaN(e)) { toast('日期格式不正確'); return; }
  if (e < s) { e = allDay ? endOfDay(s) : new Date(s.getTime() + 3600000); }

  // 儲存照片
  const photoIds = [];
  for (const p of editingPhotos) {
    await db.put('photos', p);
    photoIds.push(p.id);
  }
  // 移除被刪掉的舊照片
  if (editingEvent && editingEvent.photos) {
    for (const pid of editingEvent.photos) {
      if (!photoIds.includes(pid)) await db.del('photos', pid);
    }
  }

  const reminderVal = $('evReminder').value;
  const reminder2Val = $('reminder2Row').hidden ? '' : $('evReminder2').value;
  let url = $('evUrl').value.trim();
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  const tagIds = [...$('evTagPicker').querySelectorAll('.cal-opt.sel')].map(o => o.dataset.id);
  // 顏色:手動選過就固定用那個;沒手動選的話,標籤/家庭工作個人顏色不用存死(以後會自動跟著變),隨機決定的才需要存下來固定住
  let finalColor;
  if (colorAutoMode) {
    const resolved = resolveAutoColor(tagIds, calendarId);
    finalColor = resolved.dynamic ? null : resolved.color;
  } else {
    const selColor = $('colorPicker').querySelector('.color-swatch.sel');
    finalColor = (selColor && selColor.dataset.color) || null;
  }
  const formVals = {
    calendarId,
    title,
    allDay,
    color: finalColor,
    repeat: $('evRepeat').value,
    repeatUntil: $('repeatUntilRow').hidden ? null : ($('evRepeatUntil').value || null),
    interval: $('repeatIntervalRow').hidden ? null : (Number($('evRepeatInterval').value) || 1),
    byDay: $('repeatByDayRow').hidden ? null
      : (() => { const sel = [...$('weekdayPicker').querySelectorAll('.wd-opt.sel')].map(o => +o.dataset.wd); return sel.length ? sel : null; })(),
    reminder: reminderVal === '' ? null : Number(reminderVal),
    reminder2: reminder2Val === '' ? null : Number(reminder2Val),
    location: $('evLocation').value.trim(),
    url,
    notes: $('evNotes').value.trim(),
    photos: photoIds,
    tagIds,
  };

  // 編輯重複行程的某一次 → 問要改一次還是全部
  const isRepeating = editingEvent && editingEvent.repeat && editingEvent.repeat !== 'none';
  if (isRepeating && editingOccStart) {
    const scope = await choose('這是重複行程', ['只修改這一次', '這次以後全部', '修改所有重複']);
    if (!scope) return;
    if (scope === '只修改這一次') {
      // 原系列排除這一天,另建一筆獨立行程
      const orig = {
        ...editingEvent,
        exdates: [...(editingEvent.exdates || []), fmtYMD(new Date(editingOccStart))],
        updatedAt: Date.now(),
      };
      const single = {
        id: db.uid(), ...formVals, repeat: 'none', repeatUntil: null,
        start: s.toISOString(), end: e.toISOString(),
        createdBy: editingEvent.createdBy || sync.getUid(), attendees: editingEvent.attendees || [],
        deleted: false, updatedAt: Date.now(),
      };
      await db.put('events', orig);
      await db.put('events', single);
      events = await db.getAll('events');
      sync.pushEvent(orig);
      sync.pushEvent(single);
      sync.notifyGroup('📅 排下去', `${sync.getMemberName(sync.getUid())} 修改了「${title}」`, single);
      closeEventForm();
      render();
      toast('已修改這一次 ✅');
      return;
    }
    if (scope === '這次以後全部') {
      // 原系列在這一次的前一天結束,另外從這一次開始建立新系列,套用表單的新設定(含重複規則本身)
      const splitYMD = fmtYMD(new Date(editingOccStart));
      const orig = {
        ...editingEvent,
        repeatUntil: fmtYMD(addDays(new Date(editingOccStart), -1)),
        updatedAt: Date.now(),
      };
      const newSeries = {
        id: db.uid(), ...formVals,
        start: s.toISOString(), end: e.toISOString(),
        exdates: (editingEvent.exdates || []).filter(d => d > splitYMD),
        createdBy: editingEvent.createdBy || sync.getUid(), attendees: editingEvent.attendees || [],
        deleted: false, updatedAt: Date.now(),
      };
      await db.put('events', orig);
      await db.put('events', newSeries);
      events = await db.getAll('events');
      sync.pushEvent(orig);
      sync.pushEvent(newSeries);
      sync.notifyGroup('📅 排下去', `${sync.getMemberName(sync.getUid())} 修改了「${title}」`, newSeries);
      closeEventForm();
      render();
      toast('已更新這次以後的行程 ✅');
      return;
    }
    // 修改所有重複:保留系列原本的開始「日期」,套用表單的新時間與長度
    const origStart = new Date(editingEvent.start);
    if (!allDay) origStart.setHours(s.getHours(), s.getMinutes(), 0, 0);
    const origEnd = new Date(origStart.getTime() + (e - s));
    const ev = {
      ...editingEvent, ...formVals,
      start: origStart.toISOString(), end: origEnd.toISOString(),
      updatedAt: Date.now(),
    };
    await db.put('events', ev);
    events = await db.getAll('events');
    sync.pushEvent(ev);
    sync.notifyGroup('📅 排下去', `${sync.getMemberName(sync.getUid())} 修改了「${title}」`, ev);
    closeEventForm();
    render();
    toast('已更新所有重複 ✅');
    return;
  }

  const ev = {
    id: editingEvent ? editingEvent.id : db.uid(),
    ...formVals,
    start: s.toISOString(),
    end: e.toISOString(),
    exdates: (editingEvent && editingEvent.exdates) || [],
    createdBy: (editingEvent && editingEvent.createdBy) || sync.getUid(),
    attendees: (editingEvent && editingEvent.attendees) || [],
    deleted: false,
    updatedAt: Date.now(),
  };
  await db.put('events', ev);
  events = await db.getAll('events');
  sync.pushEvent(ev);
  sync.notifyGroup('📅 排下去', `${sync.getMemberName(sync.getUid())} ${editingEvent ? '修改了' : '新增了'}「${title}」`, ev);
  closeEventForm();
  render();
  toast(editingEvent ? '已更新' : '已新增行程 ✅');
}

async function deleteEvent(ev, occMs) {
  ev = ev || editingEvent;
  occMs = occMs !== undefined ? occMs : editingOccStart;
  if (!ev) return;
  const isRepeating = ev.repeat && ev.repeat !== 'none';
  if (isRepeating && occMs) {
    const scope = await choose('刪除重複行程', ['只刪除這一次', '這次以後全部刪除', '刪除整個重複行程']);
    if (!scope) return;
    if (scope === '只刪除這一次') {
      const updated = {
        ...ev,
        exdates: [...(ev.exdates || []), fmtYMD(new Date(occMs))],
        updatedAt: Date.now(),
      };
      await db.put('events', updated);
      events = await db.getAll('events');
      sync.pushEvent(updated);
      closeEventForm();
      closeDetail();
      render();
      toast('已刪除這一次');
      return;
    }
    if (scope === '這次以後全部刪除') {
      const updated = {
        ...ev,
        repeatUntil: fmtYMD(addDays(new Date(occMs), -1)),
        updatedAt: Date.now(),
      };
      await db.put('events', updated);
      events = await db.getAll('events');
      sync.pushEvent(updated);
      closeEventForm();
      closeDetail();
      render();
      toast('已刪除這次以後的行程');
      return;
    }
  } else if (!confirm('確定刪除這個行程?')) return;
  const updated = { ...ev, deleted: true, updatedAt: Date.now() };
  await db.put('events', updated);
  if (updated.photos) for (const pid of updated.photos) await db.del('photos', pid);
  events = await db.getAll('events');
  sync.pushEvent(updated);
  closeEventForm();
  closeDetail();
  render();
  toast('已刪除');
}

function closeEventForm() {
  $('eventSheetBackdrop').classList.remove('open');
  editingEvent = null;
  editingOccStart = null;
  editingPhotos = [];
}

// ── 複製到其他日期 ──
function openCopyDatesPicker(ev, s, e) {
  copySource = { ev, durMs: e - s };
  copySelectedDates = new Set();
  copyCursor = new Date(s);
  $('copyDatesTitle').textContent = ev.title;
  renderCopyDatesGrid();
  $('copyDatesBackdrop').classList.add('open');
}

function closeCopyDatesPicker() {
  $('copyDatesBackdrop').classList.remove('open');
  copySource = null;
}

function renderCopyDatesGrid() {
  $('copyDatesMonthLabel').textContent = `${copyCursor.getFullYear()}年${copyCursor.getMonth() + 1}月`;
  $('copyDatesWeekdayRow').innerHTML = WEEKDAYS.map((w, i) =>
    `<span class="${i === 0 ? 'wd-sun' : i === 6 ? 'wd-sat' : ''}">${w}</span>`).join('');

  const first = new Date(copyCursor.getFullYear(), copyCursor.getMonth(), 1);
  const gridStart = startOfWeek(first);
  const today = new Date();
  let html = '';
  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i);
    const ymd = fmtYMD(d);
    const cls = ['copy-date-cell'];
    if (d.getMonth() !== copyCursor.getMonth()) cls.push('other');
    if (sameDay(d, today)) cls.push('today');
    if (copySelectedDates.has(ymd)) cls.push('selected');
    html += `<div class="${cls.join(' ')}" data-date="${ymd}">${d.getDate()}</div>`;
  }
  $('copyDatesGrid').innerHTML = html;
  $('copyDatesGrid').querySelectorAll('.copy-date-cell').forEach(cell => {
    cell.onclick = () => {
      const ymd = cell.dataset.date;
      if (copySelectedDates.has(ymd)) copySelectedDates.delete(ymd); else copySelectedDates.add(ymd);
      renderCopyDatesGrid();
    };
  });
  const btn = $('btnCopyDatesConfirm');
  btn.disabled = copySelectedDates.size === 0;
  btn.textContent = copySelectedDates.size ? `複製到已選擇的日期 (${copySelectedDates.size})` : '請選擇日期';
}

async function confirmCopyDates() {
  if (!copySource || !copySelectedDates.size) return;
  const { ev, durMs } = copySource;
  const origStart = new Date(ev.start);
  let count = 0;
  for (const ymd of copySelectedDates) {
    const [y, m, dd] = ymd.split('-').map(Number);
    const newStart = new Date(y, m - 1, dd, origStart.getHours(), origStart.getMinutes(), 0, 0);
    const newEnd = new Date(newStart.getTime() + durMs);
    const clone = {
      id: db.uid(), calendarId: ev.calendarId, title: ev.title, allDay: ev.allDay, color: ev.color || null,
      start: newStart.toISOString(), end: newEnd.toISOString(),
      repeat: 'none', exdates: [], reminder: ev.reminder, reminder2: ev.reminder2 ?? null,
      location: ev.location || '', url: ev.url || '', notes: ev.notes || '', photos: ev.photos || [], tagIds: ev.tagIds || [],
      createdBy: sync.getUid(), attendees: [],
      deleted: false, updatedAt: Date.now(),
    };
    await db.put('events', clone);
    sync.pushEvent(clone);
    count++;
  }
  events = await db.getAll('events');
  closeCopyDatesPicker();
  render();
  toast(`已複製到 ${count} 天 ✅`);
}

// ── 待辦清單 ──
function renderTodoList() {
  const list = $('todoList');
  if (!list) return;
  const live = todos.filter(t => !t.deleted).sort((a, b) => (a.done - b.done) || (b.updatedAt - a.updatedAt));
  list.innerHTML = live.length ? live.map(t => `
    <div class="todo-item" data-id="${t.id}">
      <span class="todo-check ${t.done ? 'done' : ''}">${t.done ? '✓' : ''}</span>
      <span class="todo-text ${t.done ? 'done' : ''}">${esc(t.text)}</span>
      <button class="todo-del">✕</button>
    </div>`).join('') : '<div class="empty-hint">目前沒有待辦事項</div>';
  list.querySelectorAll('.todo-item').forEach(row => {
    const id = row.dataset.id;
    row.querySelector('.todo-check').onclick = () => toggleTodo(id);
    row.querySelector('.todo-del').onclick = () => deleteTodo(id);
  });
}

async function addTodo() {
  const text = $('todoInput').value.trim();
  if (!text) return;
  const t = { id: db.uid(), text, done: false, deleted: false, updatedAt: Date.now() };
  await db.put('todos', t);
  todos = await db.getAll('todos');
  sync.pushTodo(t);
  $('todoInput').value = '';
  renderTodoList();
}

async function toggleTodo(id) {
  const t = todos.find(x => x.id === id);
  if (!t) return;
  const updated = { ...t, done: !t.done, updatedAt: Date.now() };
  await db.put('todos', updated);
  todos = await db.getAll('todos');
  sync.pushTodo(updated);
  renderTodoList();
}

async function deleteTodo(id) {
  const t = todos.find(x => x.id === id);
  if (!t) return;
  const updated = { ...t, deleted: true, updatedAt: Date.now() };
  await db.put('todos', updated);
  todos = await db.getAll('todos');
  sync.pushTodo(updated);
  renderTodoList();
}

// ── 設定頁 ──
function renderSettings() {
  const list = $('calList');
  const activeCals = calendars.filter(c => !c.deleted);
  list.innerHTML = activeCals.map(c => {
    const count = events.filter(e => !e.deleted && e.calendarId === c.id).length;
    return `<div class="cal-item" data-id="${c.id}">
      <span class="cal-item-dot" style="background:${c.color};opacity:${c.hidden ? .3 : 1}"></span>
      <span class="cal-item-name" style="${c.hidden ? 'text-decoration:line-through;opacity:.5' : ''}">${esc(c.name)}</span>
      <span class="cal-item-count">${count} 個行程</span>
      <button class="icon-btn cal-toggle" data-id="${c.id}">${c.hidden ? '顯示' : '隱藏'}</button>
    </div>`;
  }).join('');
  list.querySelectorAll('.cal-item').forEach(item => {
    item.onclick = (e) => {
      if (e.target.classList.contains('cal-toggle')) return;
      openCalForm(calendars.find(c => c.id === item.dataset.id));
    };
  });
  list.querySelectorAll('.cal-toggle').forEach(btn => {
    btn.onclick = async () => {
      const cal = calendars.find(c => c.id === btn.dataset.id);
      cal.hidden = !cal.hidden;
      cal.updatedAt = Date.now();
      await db.put('calendars', cal);
      renderSettings();
      render();
    };
  });

  renderTagList();

  // 通知狀態
  if ('Notification' in window && Notification.permission === 'granted') {
    $('btnNotifyPerm').textContent = '✅ 通知已開啟';
  }
  sync.renderStatus();
}

// ── 人員標籤 ──
function renderTagList() {
  const list = $('tagList');
  const activeTags = personTags.filter(t => !t.deleted);
  list.innerHTML = activeTags.length ? activeTags.map(t => `
    <div class="cal-item" data-id="${t.id}">
      <span class="cal-item-dot" style="background:${t.color}"></span>
      <span class="cal-item-name">${esc(t.name)}</span>
      <button class="icon-btn tag-del" data-id="${t.id}">刪除</button>
    </div>`).join('') : '<p class="hint">還沒有標籤,新增之後行程表單就可以直接勾選參加者。</p>';
  list.querySelectorAll('.tag-del').forEach(btn => {
    btn.onclick = async () => {
      const tag = personTags.find(t => t.id === btn.dataset.id);
      if (!tag || !confirm(`刪除標籤「${tag.name}」?(已標註過的行程不受影響,只是之後不會再出現這個選項)`)) return;
      const updated = { ...tag, deleted: true, updatedAt: Date.now() };
      await db.put('personTags', updated);
      personTags = await db.getAll('personTags');
      sync.pushPersonTag(updated);
      renderTagList();
    };
  });
}

function openTagAddForm() {
  $('tagAddRow').hidden = false;
  $('tagNameInput').value = '';
  tagFormColor = PALETTE[Math.floor(Math.random() * PALETTE.length)];
  $('tagColorPicker').innerHTML = PALETTE.map(c =>
    `<span class="color-swatch ${c === tagFormColor ? 'sel' : ''}" data-color="${c}" style="background:${c}"></span>`).join('');
  $('tagColorPicker').querySelectorAll('.color-swatch').forEach(s => {
    s.onclick = () => {
      tagFormColor = s.dataset.color;
      $('tagColorPicker').querySelectorAll('.color-swatch').forEach(x => x.classList.remove('sel'));
      s.classList.add('sel');
    };
  });
  $('tagNameInput').focus();
}

async function saveTag() {
  const name = $('tagNameInput').value.trim();
  if (!name) { toast('請輸入標籤名稱'); return; }
  const tag = { id: db.uid(), name, color: tagFormColor, deleted: false, updatedAt: Date.now() };
  await db.put('personTags', tag);
  personTags = await db.getAll('personTags');
  sync.pushPersonTag(tag);
  $('tagAddRow').hidden = true;
  renderTagList();
  toast('標籤已新增 ✅');
}

function openCalForm(cal = null) {
  editingCal = cal;
  calFormColor = cal ? cal.color : PALETTE[Math.floor(Math.random() * PALETTE.length)];
  $('calSheetTitle').textContent = cal ? '編輯行事曆' : '新增行事曆';
  $('calName').value = cal ? cal.name : '';
  $('btnCalDelete').hidden = !cal || calendars.filter(c => !c.deleted).length <= 1;
  $('colorPalette').innerHTML = PALETTE.map(c =>
    `<span class="color-swatch ${c === calFormColor ? 'sel' : ''}" data-color="${c}" style="background:${c}"></span>`).join('');
  $('colorPalette').querySelectorAll('.color-swatch').forEach(s => {
    s.onclick = () => {
      calFormColor = s.dataset.color;
      $('colorPalette').querySelectorAll('.color-swatch').forEach(x => x.classList.remove('sel'));
      s.classList.add('sel');
    };
  });
  $('calSheetBackdrop').classList.add('open');
}

async function saveCal() {
  const name = $('calName').value.trim();
  if (!name) { toast('請輸入名稱'); return; }
  const cal = editingCal
    ? { ...editingCal, name, color: calFormColor, updatedAt: Date.now() }
    : { id: db.uid(), name, color: calFormColor, hidden: false, deleted: false, updatedAt: Date.now() };
  await db.put('calendars', cal);
  calendars = await db.getAll('calendars');
  sync.pushCalendar(cal);
  $('calSheetBackdrop').classList.remove('open');
  renderSettings();
  render();
}

async function deleteCal() {
  if (!editingCal) return;
  if (!confirm(`刪除「${editingCal.name}」?裡面的行程會一併刪除。`)) return;
  const cal = { ...editingCal, deleted: true, updatedAt: Date.now() };
  await db.put('calendars', cal);
  for (const ev of events.filter(e => e.calendarId === cal.id && !e.deleted)) {
    const dead = { ...ev, deleted: true, updatedAt: Date.now() };
    await db.put('events', dead);
    sync.pushEvent(dead);
  }
  calendars = await db.getAll('calendars');
  events = await db.getAll('events');
  sync.pushCalendar(cal);
  $('calSheetBackdrop').classList.remove('open');
  renderSettings();
  render();
}

// ── 時鐘:每分鐘更新「現在時間」紅線;切回 App 時重新整理 ──
function startClock() {
  setInterval(() => {
    const now = new Date();
    const top = (now.getHours() + now.getMinutes() / 60) * HOUR_H;
    document.querySelectorAll('.now-line').forEach(el => { el.style.top = top + 'px'; });
  }, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
}

// ── 提醒(App 開啟時的本地通知) ──
const notified = new Set();
function startReminderLoop() {
  setInterval(checkReminders, 30000);
  checkReminders();
}
function checkReminders() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (sync.cloudPushActive()) return; // 雲端推播已經接管,避免本機再跳一次重複通知
  const now = Date.now();
  const soon = occurrencesInRange(new Date(now - 26 * 3600000), new Date(now + 8 * 24 * 3600000)); // 最長提醒 1 週前;整天行程可在當天幾點提醒(此時行程已開始)
  for (const o of soon) {
    for (const slot of ['reminder', 'reminder2']) {
      const mins = o.ev[slot];
      if (mins === null || mins === undefined) continue;
      const fireAt = o.start.getTime() - mins * 60000;
      const key = o.ev.id + '|' + o.start.getTime() + '|' + slot;
      if (fireAt <= now && fireAt > now - 90000 && !notified.has(key)) {
        notified.add(key);
        const timeStr = o.ev.allDay ? '今天' : fmtHM(o.start);
        try {
          if (navigator.serviceWorker && navigator.serviceWorker.ready) {
            navigator.serviceWorker.ready.then(reg =>
              reg.showNotification('📅 ' + o.ev.title, { body: `${timeStr} · ${calById(o.ev.calendarId).name}`, tag: key, data: { eventId: o.ev.id, occMs: o.start.getTime() } }));
          } else {
            new Notification('📅 ' + o.ev.title, { body: `${timeStr} · ${calById(o.ev.calendarId).name}` });
          }
        } catch (e) { /* 通知失敗不影響主流程 */ }
      }
    }
  }
}

// ── 匯入 .ics(iPhone / TimeTree 行事曆) ──
function parseIcsDate(val) {
  let m = val.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return { date: new Date(+m[1], +m[2] - 1, +m[3]), allDay: true };
  m = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (m) {
    const date = m[7]
      ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]))
      : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return { date, allDay: false };
  }
  return null;
}

function unescapeIcs(s) {
  return s.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

async function importICS(file) {
  try {
    const text = await file.text();
    // 展開折行(ics 規範:續行以空白開頭)
    const lines = text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
    const vevents = [];
    let cur = null;
    for (const line of lines) {
      if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
      if (line === 'END:VEVENT') { if (cur) vevents.push(cur); cur = null; continue; }
      if (!cur) continue;
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const name = line.slice(0, idx).split(';')[0];
      cur[name] = line.slice(idx + 1);
    }
    if (!vevents.length) { toast('檔案裡沒有行程'); return; }

    // 匯入的行程統一放進「匯入」行事曆
    let cal = calendars.find(c => !c.deleted && c.name === '匯入');
    if (!cal) {
      cal = { id: db.uid(), name: '匯入', color: '#607D8B', hidden: false, deleted: false, updatedAt: Date.now() };
      await db.put('calendars', cal);
      sync.pushCalendar(cal);
    }

    let count = 0;
    for (const v of vevents) {
      if (!v.SUMMARY || !v.DTSTART) continue;
      const ds = parseIcsDate(v.DTSTART);
      if (!ds) continue;
      const de = v.DTEND ? parseIcsDate(v.DTEND) : null;
      const start = ds.date;
      let end = de ? de.date : new Date(start.getTime() + (ds.allDay ? 0 : 3600000));
      if (ds.allDay) {
        if (de) end = new Date(end.getTime() - 86400000); // ics 全天結束日不含當天
        end = endOfDay(end < start ? start : end);
      }
      const rr = (v.RRULE || '').match(/FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/);
      const ev = {
        id: db.uid(), calendarId: cal.id,
        title: unescapeIcs(v.SUMMARY), allDay: ds.allDay,
        start: start.toISOString(), end: end.toISOString(),
        repeat: rr ? rr[1].toLowerCase() : 'none',
        exdates: [], reminder: null,
        notes: v.DESCRIPTION ? unescapeIcs(v.DESCRIPTION) : '',
        photos: [], deleted: false, updatedAt: Date.now(),
      };
      await db.put('events', ev);
      sync.pushEvent(ev);
      count++;
    }
    calendars = await db.getAll('calendars');
    events = await db.getAll('events');
    render();
    renderSettings();
    toast(`匯入 ${count} 個行程 ✅`);
  } catch (e) { toast('匯入失敗:' + e.message); }
}

// ── 搜尋 ──
function openSearch() {
  $('searchBackdrop').classList.add('open');
  $('searchInput').value = '';
  $('searchDateFrom').value = '';
  $('searchDateTo').value = '';
  const activeCals = calendars.filter(c => !c.deleted);
  $('searchCalFilter').innerHTML = activeCals.map(c =>
    `<span class="cal-opt" data-id="${c.id}"><span class="cal-dot" style="background:${c.color}"></span>${esc(c.name)}</span>`).join('');
  $('searchCalFilter').querySelectorAll('.cal-opt').forEach(o => {
    o.onclick = () => { o.classList.toggle('sel'); runSearch(); };
  });
  $('searchResults').innerHTML = '<div class="empty-hint">輸入標題或備註關鍵字,或直接用下面的篩選條件</div>';
  setTimeout(() => $('searchInput').focus(), 250);
}

function runSearch() {
  const q = $('searchInput').value.trim().toLowerCase();
  const box = $('searchResults');
  const selectedCals = new Set([...$('searchCalFilter').querySelectorAll('.cal-opt.sel')].map(o => o.dataset.id));
  const dateFrom = $('searchDateFrom').value;
  const dateTo = $('searchDateTo').value;
  if (!q && !selectedCals.size && !dateFrom && !dateTo) {
    box.innerHTML = '<div class="empty-hint">輸入標題或備註關鍵字,或直接用下面的篩選條件</div>';
    return;
  }
  const hits = events
    .filter(ev => !ev.deleted)
    .filter(ev => !q || (ev.title || '').toLowerCase().includes(q) || (ev.notes || '').toLowerCase().includes(q))
    .filter(ev => !selectedCals.size || selectedCals.has(ev.calendarId))
    .filter(ev => !dateFrom || fmtYMD(new Date(ev.end)) >= dateFrom)
    .filter(ev => !dateTo || fmtYMD(new Date(ev.start)) <= dateTo)
    .sort((a, b) => new Date(b.start) - new Date(a.start))
    .slice(0, 50);
  if (!hits.length) { box.innerHTML = '<div class="empty-hint">找不到符合的行程</div>'; return; }
  box.innerHTML = hits.map(ev => {
    const cal = calById(ev.calendarId);
    const s = new Date(ev.start);
    const dateStr = `${s.getFullYear()}/${s.getMonth() + 1}/${s.getDate()}`
      + (ev.allDay ? ' 全天' : ' ' + fmtHM(s))
      + ((ev.repeat && ev.repeat !== 'none') ? ' 🔁' : '');
    return `<div class="ev-row" data-id="${ev.id}" data-start="${ev.start}">
      <div class="ev-row-bar" style="background:${evColor(ev)}"></div>
      <div class="ev-row-main">
        <div class="ev-row-title">${esc(ev.title)}</div>
        <div class="ev-row-time">${dateStr} · ${esc(cal.name)}</div>
      </div></div>`;
  }).join('');
  box.querySelectorAll('.ev-row').forEach(r => {
    r.onclick = () => {
      $('searchBackdrop').classList.remove('open');
      cursor = new Date(r.dataset.start);
      selectedDay = new Date(cursor);
      setView('day');
    };
  });
}

// ── 農曆(用瀏覽器內建中國曆,不用資料表) ──
const LUNAR_DAYS = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
let lunarDayFmt = null, lunarMonthFmt = null;
try {
  lunarDayFmt = new Intl.DateTimeFormat('zh-Hant-u-ca-chinese', { day: 'numeric' });
  lunarMonthFmt = new Intl.DateTimeFormat('zh-Hant-u-ca-chinese', { month: 'long' });
} catch { /* 舊瀏覽器不支援就不顯示農曆 */ }

function lunarDayNum(d) {
  if (!lunarDayFmt) return 0;
  return parseInt(lunarDayFmt.format(d).replace(/\D/g, ''), 10) || 0;
}
function lunarDayLabel(d) {
  const day = lunarDayNum(d);
  if (!day) return '';
  if (day === 1) return lunarMonthFmt.format(d); // 初一顯示月份,例如「六月」
  return LUNAR_DAYS[day - 1] || '';
}
function lunarFullLabel(d) {
  const day = lunarDayNum(d);
  if (!day) return '';
  return '農曆' + lunarMonthFmt.format(d) + (LUNAR_DAYS[day - 1] || '');
}

// ── 匯出 / 匯入 ──
async function exportData() {
  const photos = await db.getAll('photos');
  const todosData = await db.getAll('todos');
  const data = { app: 'paixiaqu', version: 1, exportedAt: new Date().toISOString(), calendars, events, photos, todos: todosData };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `排下去備份-${fmtYMD(new Date())}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('備份已下載');
}

async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'paixiaqu') { toast('這不是排下去的備份檔'); return; }
    if (!confirm(`匯入 ${data.calendars.length} 本行事曆、${data.events.length} 個行程?(與現有資料合併)`)) return;
    for (const c of data.calendars) { await db.put('calendars', c); sync.pushCalendar(c); }
    for (const e of data.events) { await db.put('events', e); sync.pushEvent(e); }
    for (const p of (data.photos || [])) await db.put('photos', p);
    for (const t of (data.todos || [])) { await db.put('todos', t); sync.pushTodo(t); }
    calendars = await db.getAll('calendars');
    events = await db.getAll('events');
    todos = await db.getAll('todos');
    render();
    renderSettings();
    renderTodoList();
    toast('匯入完成 ✅');
  } catch (e) {
    toast('匯入失敗:' + e.message);
  }
}

// ── Service Worker ──
function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  // updateViaCache:'none' 讓瀏覽器每次都直接跟網路要 sw.js,不會被 HTTP 快取卡住看不到新版本
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then(reg => reg.update().catch(() => {}))
    .catch(() => {});
  // 偵測到新版本接管後自動重新整理一次,不用使用者自己猜要不要關掉重開
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  });
}

// ── 工具 ──
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── 事件綁定 ──
function bindUI() {
  document.querySelectorAll('.view-tab').forEach(t => t.onclick = () => setView(t.dataset.view));
  $('btnPrev').onclick = () => navigate(-1);
  $('btnNext').onclick = () => navigate(1);
  $('btnToday').onclick = () => { cursor = new Date(); selectedDay = new Date(); render(); };
  $('btnAdd').onclick = () => {
    if (view !== 'month') selectedDay = new Date(cursor);
    openEventForm();
  };
  $('btnDayAgendaAdd').onclick = () => {
    $('dayAgendaBackdrop').classList.remove('open');
    openEventForm(null, { date: selectedDay });
  };

  $('btnEventCancel').onclick = closeEventForm;
  $('btnEventSave').onclick = saveEvent;
  $('btnEventDelete').onclick = deleteEvent;
  $('evAllDay').onchange = toggleTimeInputs;
  $('evRepeat').onchange = updateRepeatRowsUI;
  $('weekdayPicker').querySelectorAll('.wd-opt').forEach(o => {
    o.onclick = () => o.classList.toggle('sel');
  });
  $('btnAddReminder2').onclick = () => {
    $('reminder2Row').hidden = false;
    $('btnAddReminder2').hidden = true;
  };
  $('evStartDate').onchange = () => {
    // 開始日期改變時,結束日期跟著調整
    if ($('evEndDate').value < $('evStartDate').value) $('evEndDate').value = $('evStartDate').value;
  };
  $('btnLocSearch').onclick = searchLocation;

  // 照片放大檢視
  $('btnLightboxClose').onclick = closeLightbox;
  $('lightboxScroll').onclick = (e) => {
    if (e.target === $('lightboxImg')) $('lightbox').classList.toggle('zoomed');
    else closeLightbox();
  };
  let lbStartY = null;
  $('lightbox').addEventListener('touchstart', (e) => {
    lbStartY = $('lightbox').classList.contains('zoomed') ? null : e.touches[0].clientY;
  }, { passive: true });
  $('lightbox').addEventListener('touchend', (e) => {
    if (lbStartY !== null && e.changedTouches[0].clientY - lbStartY > 90) closeLightbox();
    lbStartY = null;
  });
  $('evLocation').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); searchLocation(); } };
  $('evPhotoInput').onchange = async (e) => {
    for (const f of e.target.files) {
      if (f.size > 10 * 1024 * 1024) { toast(`「${f.name}」超過 10MB,略過`); continue; }
      try {
        if (f.type.startsWith('image/')) {
          const data = await compressImage(f);
          if (data.length > PHOTO_MAX_BASE64) toast(`「${f.name}」壓縮後還是太大,只會存在這台裝置,家人看不到`);
          editingPhotos.push({ id: db.uid(), data, name: f.name, type: 'image/jpeg', updatedAt: Date.now() });
        } else {
          const data = await readFileAsDataURL(f);
          if (data.length > PHOTO_MAX_BASE64) toast(`「${f.name}」檔案太大,只會存在這台裝置,家人看不到`);
          editingPhotos.push({ id: db.uid(), data, name: f.name, type: f.type || 'application/octet-stream', updatedAt: Date.now() });
        }
      } catch { toast(`「${f.name}」讀取失敗`); }
    }
    e.target.value = '';
    renderPhotoStrip();
  };

  $('btnSettings').onclick = () => { renderSettings(); $('settingsPage').classList.add('open'); };
  $('btnSettingsBack').onclick = () => $('settingsPage').classList.remove('open');
  $('btnTodo').onclick = () => { renderTodoList(); $('todoPage').classList.add('open'); };
  $('btnTodoBack').onclick = () => $('todoPage').classList.remove('open');
  $('btnTodoAdd').onclick = addTodo;
  $('todoInput').onkeydown = (e) => { if (e.key === 'Enter') addTodo(); };
  $('btnAddCal').onclick = () => openCalForm();
  $('btnAddTag').onclick = openTagAddForm;
  $('btnTagConfirm').onclick = saveTag;
  $('btnCalCancel').onclick = () => $('calSheetBackdrop').classList.remove('open');
  $('btnCalSave').onclick = saveCal;
  $('btnCalDelete').onclick = deleteCal;

  $('btnCopyDatesCancel').onclick = closeCopyDatesPicker;
  $('btnCopyDatesConfirm').onclick = confirmCopyDates;
  $('copyDatesPrev').onclick = () => { copyCursor = new Date(copyCursor.getFullYear(), copyCursor.getMonth() - 1, 1); renderCopyDatesGrid(); };
  $('copyDatesNext').onclick = () => { copyCursor = new Date(copyCursor.getFullYear(), copyCursor.getMonth() + 1, 1); renderCopyDatesGrid(); };

  $('btnNotifyPerm').onclick = async () => {
    if (!('Notification' in window)) { toast('此瀏覽器不支援通知'); return; }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      await sync.subscribePush(true); // 有雲端同步 + 已加入群組時,順便訂閱「App 沒開也通知」;verbose 顯示失敗原因
      renderSettings();
    } else toast('通知未開啟');
  };

  $('btnExport').onclick = exportData;
  $('importInput').onchange = (e) => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; };
  $('icsInput').onchange = (e) => { if (e.target.files[0]) importICS(e.target.files[0]); e.target.value = ''; };

  $('btnSearch').onclick = openSearch;
  $('btnSearchClose').onclick = () => $('searchBackdrop').classList.remove('open');
  $('searchInput').oninput = runSearch;
  $('searchDateFrom').onchange = runSearch;
  $('searchDateTo').onchange = runSearch;

  // 點背景關閉 sheet(開啟後 300ms 內忽略,避免點擊穿透)
  for (const id of ['eventSheetBackdrop', 'detailBackdrop', 'calSheetBackdrop', 'searchBackdrop', 'copyDatesBackdrop', 'dayAgendaBackdrop']) {
    const el = $(id);
    let openedAt = 0;
    new MutationObserver(() => { if (el.classList.contains('open')) openedAt = Date.now(); })
      .observe(el, { attributes: true, attributeFilter: ['class'] });
    el.addEventListener('click', (e) => {
      if (e.target === el && Date.now() - openedAt > 300) el.classList.remove('open');
    });
    // 往下拖拉手把或標題列可直接關閉,不用特地按取消(在按鈕/輸入框上按下時不觸發,不影響原本點擊)
    const sheet = el.querySelector('.sheet');
    const handle = el.querySelector('.sheet-handle');
    const header = el.querySelector('.sheet-header');
    const dragZones = [handle, header].filter(Boolean);
    if (sheet && dragZones.length) {
      let startY = 0, dragging = false;
      const begin = (y) => {
        dragging = true; startY = y;
        sheet.style.transition = 'none';
      };
      const move = (y) => {
        if (!dragging) return;
        const dy = Math.max(0, y - startY);
        sheet.style.transform = dy ? `translateY(${dy}px)` : '';
      };
      const end = (y) => {
        if (!dragging) return;
        dragging = false;
        sheet.style.transition = '';
        const dy = Math.max(0, y - startY);
        sheet.style.transform = '';
        if (dy > 70) el.classList.remove('open');
      };
      for (const zone of dragZones) {
        // iOS 上原生的滑動手勢會搶走 pointer 事件,改用 touch 事件並在拖動時 preventDefault
        zone.addEventListener('touchstart', (e) => {
          if (e.target.closest('button, input, select, textarea, a')) return;
          begin(e.touches[0].clientY);
        }, { passive: true });
        zone.addEventListener('touchmove', (e) => { if (dragging) e.preventDefault(); move(e.touches[0].clientY); }, { passive: false });
        zone.addEventListener('touchend', (e) => end(e.changedTouches[0].clientY));
        zone.addEventListener('touchcancel', (e) => end(e.changedTouches[0].clientY));
        // 桌面滑鼠(測試/預覽用)
        zone.addEventListener('mousedown', (e) => {
          if (e.target.closest('button, input, select, textarea, a')) return;
          begin(e.clientY);
          const onMove = (e2) => move(e2.clientY);
          const onUp = (e2) => { end(e2.clientY); document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        });
      }
    }
  }

  // 左右滑動換週/日(月檢視改用下面貼著手指走的版本)
  let touchX = null, touchY = null;
  document.addEventListener('touchstart', (e) => {
    if (e.target.closest('.sheet, .page, .week-scroll, .month-swipe')) { touchX = null; return; }
    touchX = e.touches[0].clientX; touchY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    const dy = e.changedTouches[0].clientY - touchY;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) navigate(dx < 0 ? 1 : -1);
    touchX = null;
  }, { passive: true });

  // 月檢視左右拖曳:內容跟著手指即時滑動,放開手指才真的切換月份,拖不夠遠會彈回原位
  initMonthSwipe();
}

function initMonthSwipe() {
  const wrap = $('monthSwipe');
  const grid = $('monthGrid');
  let startX = 0, startY = 0, dragging = false, peek = null, dir = 0, width = 0;

  const cleanupPeek = () => { if (peek) { peek.remove(); peek = null; } };

  wrap.addEventListener('touchstart', (e) => {
    if (view !== 'month') return;
    startX = e.touches[0].clientX; startY = e.touches[0].clientY;
    dragging = false;
    width = wrap.clientWidth;
  }, { passive: true });

  wrap.addEventListener('touchmove', (e) => {
    if (view !== 'month') return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (!dragging) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.5) return; // 還看不出是水平拖曳,先不介入(不擋掉點擊/垂直捲動)
      dragging = true;
      dir = dx < 0 ? 1 : -1; // 1=下一個月(往左滑),-1=上一個月(往右滑)
      const peekMonth = new Date(cursor.getFullYear(), cursor.getMonth() + dir, 1);
      peek = document.createElement('div');
      peek.className = 'month-grid peek';
      peek.innerHTML = buildMonthCells(peekMonth);
      peek.style.transform = `translateX(${dir * width}px)`;
      wrap.appendChild(peek);
    }
    e.preventDefault();
    grid.style.transition = 'none';
    if (peek) peek.style.transition = 'none';
    grid.style.transform = `translateX(${dx}px)`;
    if (peek) peek.style.transform = `translateX(${dir * width + dx}px)`;
  }, { passive: false });

  wrap.addEventListener('touchend', (e) => {
    if (view !== 'month' || !dragging) { dragging = false; return; }
    dragging = false;
    const dx = e.changedTouches[0].clientX - startX;
    const commit = Math.abs(dx) > Math.min(90, width * 0.25);
    grid.style.transition = 'transform .22s ease-out';
    if (peek) peek.style.transition = 'transform .22s ease-out';
    if (commit) {
      grid.style.transform = `translateX(${-dir * width}px)`;
      if (peek) peek.style.transform = 'translateX(0)';
      setTimeout(() => {
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + dir, 1);
        grid.style.transition = 'none';
        grid.style.transform = '';
        cleanupPeek();
        renderTitle();
        renderMonth();
      }, 220);
    } else {
      grid.style.transform = '';
      if (peek) peek.style.transform = `translateX(${dir * width}px)`;
      setTimeout(cleanupPeek, 220);
    }
  });

  wrap.addEventListener('touchcancel', () => {
    dragging = false;
    grid.style.transition = 'none';
    grid.style.transform = '';
    cleanupPeek();
  });
}

init();
