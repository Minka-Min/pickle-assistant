'use strict';
/* 피클 비서 v0.1 (개인용)
   - 모든 데이터는 이 기기의 localStorage에만 저장된다. 서버로 보내지 않는다.
   - 서류함에는 목록·만료일·발급처만 저장한다. 고유식별번호는 입력을 막는다. */

const APP_VERSION = '0.1.2';
const KEY = 'pickle.v1';
const PIN_LEN = 6;
const ALERT_DAYS = 60;          // 서류 만료 알림 기준(일)

/* ---------- 저장소 ---------- */
function defaultState() {
  return {
    version: 1,
    todos: [], events: [], docs: [], inbody: [], ledger: [],
    settings: { name: '', pinHash: null, pinSalt: null, lockOnHide: true, briefUrl: '' }
  };
}
function normalize(s) {
  const d = defaultState();
  if (!s || typeof s !== 'object') return d;
  for (const k of ['todos', 'events', 'docs', 'inbody', 'ledger']) d[k] = Array.isArray(s[k]) ? s[k] : [];
  d.settings = Object.assign(d.settings, s.settings || {});
  return d;
}
function load() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? normalize(JSON.parse(raw)) : defaultState();
  } catch (e) { return defaultState(); }
}
let state = load();
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); }
  catch (e) { toast('저장하지 못했어요. 기기 저장 공간을 확인하세요.'); }
}
function upsert(coll, rec) {
  const arr = state[coll];
  const i = arr.findIndex((x) => x.id === rec.id);
  if (i >= 0) arr[i] = rec; else arr.push(rec);
}
function removeItem(coll, id) { state[coll] = state[coll].filter((x) => x.id !== id); }

/* ---------- 동기화 (비공개 Gist에서 읽기) ----------
   Gist ID는 localStorage에만 두고 소스코드에는 넣지 않는다.
   Gist에 올려 둔 pickle-state.json이 이 기기보다 새로울 때만 기록을 바꾼다. */
const SYNC_KEY = 'pickle.sync';
const PRESYNC_KEY = 'pickle.presync';
const GIST_FILE = 'pickle-state.json';
const GIST_ID_RE = /^[0-9a-f]{8,64}$/i;
const SYNC_GAP = 60 * 1000;   // 자동 동기화 최소 간격(GitHub API 호출 한도 보호)
let syncCfg = loadSync();
let syncing = false;
function loadSync() {
  try {
    const o = JSON.parse(localStorage.getItem(SYNC_KEY) || '{}');
    return {
      gistId: typeof o.gistId === 'string' ? o.gistId : '',
      lastSyncAt: Number(o.lastSyncAt) || 0,
      checkedAt: Number(o.checkedAt) || 0
    };
  } catch (e) { return { gistId: '', lastSyncAt: 0, checkedAt: 0 }; }
}
function saveSync() {
  try { localStorage.setItem(SYNC_KEY, JSON.stringify(syncCfg)); }
  catch (e) { /* 저장 공간이 없으면 다음에 다시 시도한다 */ }
}
const syncOn = () => GIST_ID_RE.test(syncCfg.gistId);
const fmtWhen = (ts) => {
  if (!ts) return '아직 없음';
  const d = new Date(ts);
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
// Gist 주소를 붙여 넣어도 되고 ID만 넣어도 된다
function gistIdOf(text) { const m = String(text || '').trim().match(/[0-9a-f]{8,64}/i); return m ? m[0] : ''; }

async function fetchGistState() {
  const url = `https://api.github.com/gists/${encodeURIComponent(syncCfg.gistId)}?t=${Date.now()}`;
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
  } catch (e) { throw new Error('인터넷에 연결하지 못했어요.'); }
  if (res.status === 404) throw new Error('Gist를 찾을 수 없어요. ID를 확인하세요.');
  if (res.status === 403 || res.status === 429) throw new Error('GitHub 요청 한도를 넘었어요. 잠시 뒤 다시 시도하세요.');
  if (!res.ok) throw new Error(`GitHub 오류 (${res.status})`);
  const gist = await res.json();
  const f = gist.files && gist.files[GIST_FILE];
  if (!f) throw new Error(`Gist에 ${GIST_FILE} 파일이 없어요.`);
  let text = f.content || '';
  if (f.truncated && f.raw_url) {               // 파일이 커서 잘려 왔으면 원본을 다시 받는다
    const raw = await fetch(`${f.raw_url}?t=${Date.now()}`, { cache: 'no-store' });
    if (raw.ok) text = await raw.text();
  }
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('Gist 파일을 읽지 못했어요(형식 오류).'); }
  if (!data || typeof data !== 'object' || !('settings' in data)) throw new Error('피클 백업 형식이 아니에요.');
  const stamp = Date.parse(data.exportedAt || '') || Date.parse(gist.updated_at || '') || Date.now();
  return { data, stamp };
}

function applyRemote(data) {
  const cur = state.settings;
  const keep = { pinHash: cur.pinHash, pinSalt: cur.pinSalt, lockOnHide: cur.lockOnHide, briefUrl: cur.briefUrl };
  try { localStorage.setItem(PRESYNC_KEY, JSON.stringify(state)); }   // 덮어쓰기 전 상태를 남겨 둔다
  catch (e) { /* 무시 */ }
  state = normalize(data);
  state.settings.pinHash = keep.pinHash;
  state.settings.pinSalt = keep.pinSalt;
  state.settings.lockOnHide = keep.lockOnHide;
  state.settings.briefUrl = keep.briefUrl;
  save();
}

async function syncNow(opts) {
  const o = opts || {};
  if (!syncOn()) { if (!o.quiet) toast('먼저 Gist를 연결하세요'); return false; }
  if (syncing) return false;
  if (!o.manual && !o.force && syncCfg.checkedAt && Date.now() - syncCfg.checkedAt < SYNC_GAP) return false;
  syncing = true;
  try {
    const r = await fetchGistState();
    syncCfg.checkedAt = Date.now();
    let got = false;
    if (o.force || !syncCfg.lastSyncAt || r.stamp > syncCfg.lastSyncAt) {
      applyRemote(r.data);
      syncCfg.lastSyncAt = r.stamp;
      got = true;
    }
    saveSync();
    if (got) { render(); toast('새 데이터를 불러왔어요'); }
    else if (o.manual) { render(); toast('이미 최신 상태예요'); }
    else if (currentView() === 'settings') render();
    return true;
  } catch (e) {
    syncCfg.checkedAt = Date.now(); saveSync();
    if (!o.quiet) { toast(e.message || '동기화하지 못했어요'); if (currentView() === 'settings') render(); }
    return false;
  } finally { syncing = false; }
}

// 앱이 #gist=<id> 또는 ?gist=<id> 로 열리면 연결하고 주소창에서 파라미터를 지운다
function takeGistParam() {
  const q = new URLSearchParams(location.search);
  let id = q.get('gist') || q.get('sync') || '';
  let fromHash = false;
  const m = /^(?:gist|sync)=(.+)$/.exec(location.hash.slice(1));
  if (!id && m) { id = m[1]; fromHash = true; }
  if (!id) return '';
  q.delete('gist'); q.delete('sync');
  const qs = q.toString();
  const hash = fromHash ? '' : location.hash;
  try { history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : '') + hash); }
  catch (e) { /* 무시 */ }
  try { return decodeURIComponent(id).trim(); } catch (e) { return id.trim(); }
}

/* ---------- 도우미 ---------- */
const $ = (s) => document.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const daysBetween = (a, b) => Math.round((parseYmd(b) - parseYmd(a)) / 86400000);
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const fmtLong = (s) => { const d = parseYmd(s); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WD[d.getDay()]}요일`; };
const fmtShort = (s) => { const d = parseYmd(s); return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`; };
const fmtMD = (s) => { const d = parseYmd(s); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; };
const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const num1 = (n) => (Math.round(n * 10) / 10).toFixed(1);
const sum = (arr) => arr.reduce((a, x) => a + (Number(x.amount) || 0), 0);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const byTime = (a, b) => (a.time || '').localeCompare(b.time || '');
const formObj = (f) => Object.fromEntries(new FormData(f));
const shiftMonth = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
function emptyBox(title, sub) { return `<div class="card empty"><b>${title}</b>${sub}</div>`; }
function randHex(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/* SHA-256 (PIN 해시용). HTTPS가 아닌 환경에서도 같은 결과가 나오도록 순수 JS로 계산한다. */
function sha256(ascii) {
  const rotr = (v, a) => (v >>> a) | (v << (32 - a));
  const maxWord = 2 ** 32;
  let result = '';
  const words = [];
  const bitLen = ascii.length * 8;
  const hash = []; const k = [];
  const isComposite = {};
  for (let c = 2, n = 0; n < 64; c++) {
    if (!isComposite[c]) {
      for (let i = 0; i < 313; i += c) isComposite[i] = c;
      hash[n] = (Math.pow(c, 0.5) * maxWord) | 0;
      k[n++] = (Math.pow(c, 1 / 3) * maxWord) | 0;
    }
  }
  ascii += '\x80';
  while (ascii.length % 64 - 56) ascii += '\x00';
  for (let i = 0; i < ascii.length; i++) {
    const j = ascii.charCodeAt(i);
    if (j >> 8) return null;
    words[i >> 2] |= j << ((3 - i) % 4) * 8;
  }
  words[words.length] = (bitLen / maxWord) | 0;
  words[words.length] = bitLen;
  let H = hash.slice(0, 8);
  for (let j = 0; j < words.length;) {
    const w = words.slice(j, j += 16);
    const old = H;
    H = H.slice(0, 8);
    for (let i = 0; i < 64; i++) {
      const w15 = w[i - 15], w2 = w[i - 2];
      const a = H[0], e = H[4];
      const t1 = H[7] + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & H[5]) ^ (~e & H[6])) + k[i] +
        (w[i] = i < 16 ? w[i] : (w[i - 16] + (rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] + (rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10))) | 0);
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & H[1]) ^ (a & H[2]) ^ (H[1] & H[2]));
      H = [(t1 + t2) | 0].concat(H);
      H[4] = (H[4] + t1) | 0;
    }
    for (let i = 0; i < 8; i++) H[i] = (H[i] + old[i]) | 0;
  }
  for (let i = 0; i < 8; i++) {
    for (let j = 3; j + 1; j--) {
      const b = (H[i] >> (j * 8)) & 255;
      result += (b < 16 ? '0' : '') + b.toString(16);
    }
  }
  return result;
}

/* ---------- 화면 전환 ---------- */
const ui = { calMonth: today().slice(0, 7), calSel: today(), moneyMonth: today().slice(0, 7), metric: 'weight' };
const VIEWS = {
  today: { title: '오늘', render: renderToday },
  calendar: { title: '일정', render: renderCalendar, fab: () => openEventForm(null, ui.calSel) },
  docs: { title: '서류함', render: renderDocs, fab: () => openDocForm(null) },
  health: { title: '건강', render: renderHealth, fab: () => openInbodyForm(null) },
  money: { title: '가계부', render: renderMoney, fab: () => openLedgerForm(null) },
  settings: { title: '설정', render: renderSettings }
};
function currentView() { const v = location.hash.slice(1); return VIEWS[v] ? v : 'today'; }
function render() {
  const name = currentView();
  const v = VIEWS[name];
  $('#title').textContent = v.title;
  $('#view').innerHTML = v.render();
  $('#fab').hidden = !v.fab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  $('#settings-btn').classList.toggle('active', name === 'settings');
}
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); });
$('#fab').addEventListener('click', () => { const v = VIEWS[currentView()]; if (v.fab) v.fab(); });

/* ---------- 바텀 시트 / 토스트 ---------- */
function openSheet(title, html) {
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  document.body.classList.add('no-scroll');
}
function closeSheet() {
  $('#sheet').hidden = true;
  $('#sheet-body').innerHTML = '';
  document.body.classList.remove('no-scroll');
}
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}
function formError(f, msg) {
  let p = f.querySelector('.form-error');
  if (!p) { p = document.createElement('p'); p.className = 'form-error'; f.querySelector('.form-actions').before(p); }
  p.textContent = msg;
}

/* ============ 오늘 ============ */
function renderToday() {
  const t = today();
  const h = new Date().getHours();
  const greet = h < 5 ? '늦은 밤이에요' : h < 11 ? '좋은 아침이에요' : h < 17 ? '좋은 오후예요' : '편안한 저녁이에요';
  const evs = state.events.filter((e) => e.date === t).sort(byTime);
  const soon = state.events
    .filter((e) => e.date > t && daysBetween(t, e.date) <= 7)
    .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')))
    .slice(0, 3);
  const todos = [...state.todos].sort((a, b) => (a.done - b.done) || (a.created - b.created));
  const undone = todos.filter((x) => !x.done).length;
  const alerts = state.docs
    .filter((d) => d.expiry && daysBetween(t, d.expiry) <= ALERT_DAYS)
    .sort((a, b) => a.expiry.localeCompare(b.expiry));
  const month = t.slice(0, 7);
  const monthExp = sum(state.ledger.filter((x) => x.type === 'expense' && x.date.startsWith(month)));
  const todayExp = sum(state.ledger.filter((x) => x.type === 'expense' && x.date === t));
  const ib = sortedInbody();
  const last = ib[ib.length - 1], prev = ib[ib.length - 2];

  const parts = [`오늘 일정 ${evs.length}건`, `남은 할 일 ${undone}건`];
  if (alerts.length) parts.push(`만료 임박 서류 ${alerts.length}건`);

  return `
  <section class="hero">
    <p class="hero-date">${fmtLong(t)}</p>
    <h2>${greet}${state.settings.name ? `, ${esc(state.settings.name)}님` : ''}</h2>
    <p class="hero-sub">${parts.join(' · ')}</p>
  </section>

  ${state.settings.briefUrl
    ? `<a class="card brief" href="${esc(state.settings.briefUrl)}" target="_blank" rel="noopener noreferrer">
        <span class="brief-icon"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg></span>
        <span class="li-main"><b>업무 아침 브리핑</b><small>회사 일정 · 미확인 메일 · 할 일 (평일 아침 갱신)</small></span>
        <span class="brief-go">열기 ↗</span>
      </a>`
    : `<button class="card brief muted-card" data-action="edit-brief">
        <span class="li-main"><b>업무 아침 브리핑 연결</b><small>Notion 브리핑 페이지 주소를 넣으면 여기서 바로 열 수 있어요</small></span>
        <span class="brief-go">연결</span>
      </button>`}

  <div class="card">
    <div class="card-head"><h3>오늘 일정</h3><button class="text-btn" data-action="event-add" data-date="${t}">+ 추가</button></div>
    ${evs.length ? evs.map(eventRow).join('') : '<div class="empty-inline">오늘은 등록된 일정이 없어요.</div>'}
    ${soon.length ? `<div class="section-title" style="margin:12px 0 2px">다가오는 일정</div>${soon.map((e) => eventRow(e, true)).join('')}` : ''}
  </div>

  <div class="card">
    <div class="card-head"><h3>할 일</h3>${todos.some((x) => x.done) ? '<button class="text-btn" data-action="todo-clear">완료 항목 지우기</button>' : ''}</div>
    ${todos.length ? todos.map(todoRow).join('') : '<div class="empty-inline">할 일을 적어두면 여기서 체크할 수 있어요.</div>'}
    <form class="inline-form" data-form="todo">
      <input name="text" maxlength="120" placeholder="할 일 추가" autocomplete="off" enterkeyhint="done">
      <button class="btn primary sm">추가</button>
    </form>
  </div>

  ${alerts.length ? `
  <div class="card">
    <div class="card-head"><h3>서류 만료 알림</h3><button class="text-btn" data-action="go" data-view="docs">서류함</button></div>
    ${alerts.map((d) => `<button class="list-item" data-action="doc-edit" data-id="${d.id}">
      <span class="li-main"><b>${esc(d.name)}</b><small>만료 ${fmtShort(d.expiry)}</small></span>${dBadge(d.expiry)}</button>`).join('')}
  </div>` : ''}

  <div class="grid2">
    <button class="card mini" data-action="go" data-view="money">
      <div class="label">이번 달 지출</div>
      <div class="value">${won(monthExp)}</div>
      <div class="sub">오늘 ${won(todayExp)}</div>
    </button>
    <button class="card mini" data-action="go" data-view="health">
      <div class="label">최근 체중</div>
      <div class="value">${last ? `${num1(last.weight)}kg` : '—'}</div>
      <div class="sub">${last ? (prev ? `지난 기록 대비 ${signed(last.weight - prev.weight)}kg` : fmtShort(last.date)) : '인바디 기록 없음'}</div>
    </button>
  </div>`;
}
function eventRow(e, withDate) {
  return `<button class="list-item" data-action="event-edit" data-id="${e.id}">
    <span class="time">${withDate ? fmtMD(e.date) : (e.time || '종일')}</span>
    <span class="li-main"><b>${esc(e.title)}</b>${withDate && e.time ? `<small>${e.time}</small>` : ''}${!withDate && e.memo ? `<small>${esc(e.memo)}</small>` : ''}</span>
  </button>`;
}
function todoRow(x) {
  return `<div class="todo ${x.done ? 'done' : ''}">
    <button class="check" data-action="todo-toggle" data-id="${x.id}" aria-label="${x.done ? '완료 취소' : '완료'}">${x.done ? ICON_CHECK : ''}</button>
    <span class="todo-text">${esc(x.text)}</span>
    <button class="del-btn" data-action="todo-del" data-id="${x.id}" aria-label="삭제">×</button>
  </div>`;
}
const signed = (n) => (n > 0 ? '+' : n < 0 ? '−' : '±') + num1(Math.abs(n));

/* ============ 일정 ============ */
function renderCalendar() {
  const [y, m] = ui.calMonth.split('-').map(Number);
  const startW = new Date(y, m - 1, 1).getDay();
  const daysIn = new Date(y, m, 0).getDate();
  const t = today();
  const counts = {};
  state.events.forEach((e) => { if (e.date.startsWith(ui.calMonth)) counts[e.date] = (counts[e.date] || 0) + 1; });
  let cells = '';
  for (let i = 0; i < startW; i++) cells += '<div class="cal-cell empty"></div>';
  for (let d = 1; d <= daysIn; d++) {
    const ds = `${ui.calMonth}-${pad(d)}`;
    const wd = (startW + d - 1) % 7;
    const cls = ['cal-cell', wd === 0 ? 'sun' : '', wd === 6 ? 'sat' : '', ds === t ? 'today' : '', ds === ui.calSel ? 'sel' : ''].join(' ');
    cells += `<button class="${cls}" data-action="cal-pick" data-date="${ds}" aria-label="${m}월 ${d}일${counts[ds] ? `, 일정 ${counts[ds]}건` : ''}"><span>${d}</span>${counts[ds] ? '<i class="dot"></i>' : ''}</button>`;
  }
  const list = state.events.filter((e) => e.date === ui.calSel).sort(byTime);
  return `
  <div class="card">
    <div class="cal-head">
      <button class="icon-btn" data-action="cal-move" data-n="-1" aria-label="이전 달"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
      <strong>${y}년 ${m}월</strong>
      <button class="icon-btn" data-action="cal-move" data-n="1" aria-label="다음 달"><svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>
    </div>
    <div class="cal-grid">${WD.map((w, i) => `<div class="cal-wd ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${w}</div>`).join('')}</div>
    <div class="cal-grid">${cells}</div>
    <div class="cal-foot"><button class="text-btn" data-action="cal-today">오늘로 이동</button></div>
  </div>
  <h3 class="section-title">${fmtLong(ui.calSel)}</h3>
  ${list.length ? `<div class="card">${list.map((e) => eventRow(e)).join('')}</div>`
    : emptyBox('일정이 없어요', '아래 + 버튼으로 이 날짜에 일정을 추가하세요.')}`;
}
function openEventForm(id, date) {
  const ev = id ? state.events.find((x) => x.id === id) : null;
  const d = ev || { date: date || today(), time: '', title: '', memo: '' };
  openSheet(ev ? '일정 수정' : '새 일정', `
  <form class="form" data-form="event">
    <input type="hidden" name="id" value="${esc(ev ? ev.id : '')}">
    <label>제목<input name="title" required maxlength="80" value="${esc(d.title)}" placeholder="예: 치과 예약"></label>
    <div class="row2">
      <label>날짜<input type="date" name="date" required value="${esc(d.date)}"></label>
      <label>시간 <span class="hint">(비우면 종일)</span><input type="time" name="time" value="${esc(d.time)}"></label>
    </div>
    <label>메모<textarea name="memo" rows="3" maxlength="500">${esc(d.memo)}</textarea></label>
    <div class="form-actions">
      ${ev ? `<button type="button" class="btn danger" data-action="event-del" data-id="${ev.id}">삭제</button>` : ''}
      <button class="btn primary">저장</button>
    </div>
  </form>`);
}

/* ============ 서류함 ============ */
const DOC_PRESETS = [
  { k: '주민등록증', link: 'https://www.gov.kr' },
  { k: '운전면허증', link: 'https://www.safedriving.or.kr' },
  { k: '여권', link: 'https://www.passport.go.kr' },
  { k: '개인통관고유부호', link: 'https://unipass.customs.go.kr' },
  { k: '주민등록등본·초본', link: 'https://www.gov.kr' },
  { k: '가족관계증명서', link: 'https://efamily.scourt.go.kr' },
  { k: '재직증명서', link: '' },
  { k: '기타', link: '' }
];
// 주민등록번호, 여권번호(구·신형), 개인통관고유부호, 운전면허번호
const SENSITIVE = [
  /\d{6}\s*-?\s*[1-8]\d{6}/,
  /\b[MSRODG]\d{8}\b/i,
  /\b[MSRODG]\d{3}[A-Z]\d{4}\b/i,
  /\bP\d{12}\b/i,
  /\d{2}\s*-\s*\d{2}\s*-\s*\d{6}\s*-\s*\d{2}/
];
function dBadge(expiry) {
  if (!expiry) return '<span class="badge">만료 없음</span>';
  const dd = daysBetween(today(), expiry);
  if (dd < 0) return '<span class="badge danger">만료됨</span>';
  if (dd === 0) return '<span class="badge danger">오늘 만료</span>';
  const cls = dd <= 30 ? 'danger' : dd <= 90 ? 'warn' : 'ok';
  return `<span class="badge ${cls}">D-${dd}</span>`;
}
function renderDocs() {
  const docs = [...state.docs].sort((a, b) => (a.expiry || '9999').localeCompare(b.expiry || '9999'));
  return `
  <div class="notice"><b>보안 안내</b><br>이 서류함은 <b>목록·만료일·발급처</b>만 관리해요. 서류 원본과 주민등록번호·여권번호 같은 고유식별번호는 저장하지 않아요. 원본은 iCloud(고급 데이터 보호) 같은 별도 보관함에 두세요.</div>
  ${docs.length ? docs.map(docCard).join('') : emptyBox('등록된 서류가 없어요', '아래 + 버튼으로 보관 중인 서류를 추가하세요.')}`;
}
function docCard(d) {
  return `<div class="card">
    <div class="doc-top">
      <div><b>${esc(d.name)}</b><small>${esc(d.kind)}${d.location ? ` · ${esc(d.location)}` : ''}</small></div>
      ${dBadge(d.expiry)}
    </div>
    <div class="doc-meta">${[d.issued ? `발급 ${fmtShort(d.issued)}` : '', d.expiry ? `만료 ${fmtShort(d.expiry)}` : '만료일 없음'].filter(Boolean).join(' · ')}</div>
    ${d.memo ? `<div class="doc-meta">${esc(d.memo)}</div>` : ''}
    <div class="doc-actions">
      ${d.link ? `<a class="btn ghost sm" href="${esc(d.link)}" target="_blank" rel="noopener noreferrer">발급처 열기 ↗</a>` : ''}
      <button class="btn ghost sm" data-action="doc-edit" data-id="${d.id}">수정</button>
    </div>
  </div>`;
}
function openDocForm(id) {
  const doc = id ? state.docs.find((x) => x.id === id) : null;
  const d = doc || { kind: DOC_PRESETS[0].k, name: '', issued: '', expiry: '', location: '', link: DOC_PRESETS[0].link, memo: '' };
  openSheet(doc ? '서류 수정' : '서류 추가', `
  <form class="form" data-form="doc">
    <input type="hidden" name="id" value="${esc(doc ? doc.id : '')}">
    <label>종류
      <select name="kind" data-change="doc-kind">
        ${DOC_PRESETS.map((p) => `<option ${p.k === d.kind ? 'selected' : ''}>${p.k}</option>`).join('')}
      </select>
    </label>
    <label>이름 <span class="hint">(비우면 종류 이름 사용)</span><input name="name" maxlength="40" value="${esc(d.name)}" placeholder="예: 내 여권"></label>
    <div class="row2">
      <label>발급일<input type="date" name="issued" value="${esc(d.issued)}"></label>
      <label>만료일<input type="date" name="expiry" value="${esc(d.expiry)}"></label>
    </div>
    <label>원본 보관 위치<input name="location" maxlength="60" value="${esc(d.location)}" placeholder="예: iCloud › 중요서류 폴더"></label>
    <label>발급처 링크<input name="link" type="url" inputmode="url" maxlength="300" value="${esc(d.link)}" placeholder="https://"></label>
    <label>메모 <span class="hint">(번호는 적지 마세요)</span><textarea name="memo" rows="2" maxlength="200">${esc(d.memo)}</textarea></label>
    <div class="form-actions">
      ${doc ? `<button type="button" class="btn danger" data-action="doc-del" data-id="${doc.id}">삭제</button>` : ''}
      <button class="btn primary">저장</button>
    </div>
  </form>`);
}

/* ============ 건강(인바디) ============ */
const METRICS = {
  weight: { label: '체중', unit: 'kg', goodDown: true },
  muscle: { label: '골격근량', unit: 'kg', goodDown: false },
  fat: { label: '체지방률', unit: '%', goodDown: true }
};
function sortedInbody() { return [...state.inbody].sort((a, b) => a.date.localeCompare(b.date)); }
function deltaHtml(key, cur, prev) {
  if (cur == null || prev == null) return '<span class="delta flat">&nbsp;</span>';
  const diff = cur - prev;
  if (Math.abs(diff) < 0.05) return '<span class="delta flat">변화 없음</span>';
  const good = METRICS[key].goodDown ? diff < 0 : diff > 0;
  return `<span class="delta ${good ? 'good' : 'bad'}">${signed(diff)}</span>`;
}
function renderHealth() {
  const ib = sortedInbody();
  if (!ib.length) return emptyBox('인바디 기록이 없어요', '아래 + 버튼으로 체중·골격근량·체지방률을 기록하세요.');
  const last = ib[ib.length - 1], prev = ib[ib.length - 2] || {};
  const stat = (k) => `<div class="stat"><div class="label">${METRICS[k].label}</div>
    <div class="value">${last[k] != null ? num1(last[k]) : '—'}<small>${last[k] != null ? METRICS[k].unit : ''}</small></div>
    ${deltaHtml(k, last[k], prev[k])}</div>`;
  const pts = ib.filter((r) => r[ui.metric] != null).slice(-12).map((r) => ({ d: r.date, y: Number(r[ui.metric]) }));
  return `
  <div class="card">
    <div class="card-head"><h3>최근 기록</h3><span class="muted small">${fmtShort(last.date)}</span></div>
    <div class="stats">${stat('weight')}${stat('muscle')}${stat('fat')}</div>
  </div>
  <div class="card">
    <div class="card-head"><h3>추이</h3></div>
    <div class="chips">${Object.entries(METRICS).map(([k, m]) => `<button class="chip ${ui.metric === k ? 'active' : ''}" data-action="metric" data-m="${k}">${m.label}</button>`).join('')}</div>
    ${lineChart(pts, METRICS[ui.metric])}
  </div>
  <div class="card">
    <h3>전체 기록</h3>
    <div class="table-row head"><span>날짜</span><span>체중</span><span>골격근</span><span>체지방률</span></div>
    ${[...ib].reverse().map((r) => `<button class="table-row" data-action="inbody-edit" data-id="${r.id}">
      <span>${fmtShort(r.date)}</span><span>${num1(r.weight)}</span><span>${r.muscle != null ? num1(r.muscle) : '—'}</span><span>${r.fat != null ? num1(r.fat) + '%' : '—'}</span></button>`).join('')}
  </div>`;
}
function lineChart(pts, metric) {
  if (pts.length < 2) return '<p class="muted center small">기록이 2개 이상이면 추이 그래프가 보여요.</p>';
  const W = 320, H = 150, L = 12, R = 12, T = 22, B = 24;
  let min = Math.min(...pts.map((p) => p.y)), max = Math.max(...pts.map((p) => p.y));
  if (min === max) { min -= 1; max += 1; }
  const padY = (max - min) * 0.15; min -= padY; max += padY;
  const x = (i) => L + (i * (W - L - R)) / (pts.length - 1);
  const y = (v) => T + ((max - v) * (H - T - B)) / (max - min);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join(' ');
  const last = pts.length - 1;
  const grid = [0.25, 0.5, 0.75].map((f) => `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${(T + f * (H - T - B)).toFixed(1)}" y2="${(T + f * (H - T - B)).toFixed(1)}"/>`).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${metric.label} 추이, 최근 ${num1(pts[last].y)}${metric.unit}">
    ${grid}
    <path class="line" d="${path}"/>
    ${pts.map((p, i) => `<circle class="pt" cx="${x(i).toFixed(1)}" cy="${y(p.y).toFixed(1)}" r="${i === last ? 4.5 : 3}"/>`).join('')}
    <text class="val" x="${x(last).toFixed(1)}" y="${(y(pts[last].y) - 10).toFixed(1)}" text-anchor="end">${num1(pts[last].y)}${metric.unit}</text>
    <text x="${L}" y="${H - 6}">${fmtMD(pts[0].d)}</text>
    <text x="${W - R}" y="${H - 6}" text-anchor="end">${fmtMD(pts[last].d)}</text>
  </svg>`;
}
function openInbodyForm(id) {
  const rec = id ? state.inbody.find((x) => x.id === id) : null;
  const d = rec || { date: today(), weight: '', muscle: '', fat: '', memo: '' };
  const v = (n) => (n == null || n === '' ? '' : n);
  openSheet(rec ? '인바디 기록 수정' : '인바디 기록', `
  <form class="form" data-form="inbody">
    <input type="hidden" name="id" value="${esc(rec ? rec.id : '')}">
    <label>측정일<input type="date" name="date" required value="${esc(d.date)}"></label>
    <div class="row3">
      <label>체중(kg)<input name="weight" type="number" inputmode="decimal" step="0.1" min="20" max="300" required value="${v(d.weight)}"></label>
      <label>골격근(kg)<input name="muscle" type="number" inputmode="decimal" step="0.1" min="5" max="100" value="${v(d.muscle)}"></label>
      <label>체지방(%)<input name="fat" type="number" inputmode="decimal" step="0.1" min="1" max="70" value="${v(d.fat)}"></label>
    </div>
    <label>메모<input name="memo" maxlength="100" value="${esc(d.memo || '')}" placeholder="예: 헬스장 인바디"></label>
    <div class="form-actions">
      ${rec ? `<button type="button" class="btn danger" data-action="inbody-del" data-id="${rec.id}">삭제</button>` : ''}
      <button class="btn primary">저장</button>
    </div>
  </form>`);
}

/* ============ 가계부 ============ */
const CATS = {
  expense: ['식비', '카페·간식', '교통', '쇼핑', '생활', '의료·건강', '문화·여가', '경조사', '통신', '주거', '기타'],
  income: ['급여', '부수입', '용돈', '환급', '기타']
};
function renderMoney() {
  const m = ui.moneyMonth;
  const [y, mm] = m.split('-').map(Number);
  const items = state.ledger.filter((x) => x.date.startsWith(m));
  const inc = sum(items.filter((x) => x.type === 'income'));
  const exp = sum(items.filter((x) => x.type === 'expense'));
  const byCat = {};
  items.filter((x) => x.type === 'expense').forEach((x) => { byCat[x.cat] = (byCat[x.cat] || 0) + Number(x.amount); });
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const top = cats.length ? cats[0][1] : 1;
  const days = {};
  items.forEach((x) => { (days[x.date] = days[x.date] || []).push(x); });
  const dayKeys = Object.keys(days).sort().reverse();

  return `
  <div class="card">
    <div class="cal-head">
      <button class="icon-btn" data-action="money-move" data-n="-1" aria-label="이전 달"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
      <strong>${y}년 ${mm}월</strong>
      <button class="icon-btn" data-action="money-move" data-n="1" aria-label="다음 달"><svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>
    </div>
    <div class="money-sum">
      <div class="stat"><div class="label">수입</div><div class="value income">${won(inc)}</div></div>
      <div class="stat"><div class="label">지출</div><div class="value expense">${won(exp)}</div></div>
      <div class="stat"><div class="label">남은 돈</div><div class="value">${won(inc - exp)}</div></div>
    </div>
  </div>
  ${cats.length ? `<div class="card"><h3>지출 분류</h3>
    ${cats.map(([c, v]) => `<div class="bar-row"><span>${esc(c)}</span><div class="bar"><i style="width:${Math.max(3, (v / top) * 100).toFixed(1)}%"></i></div><span>${won(v)}</span></div>`).join('')}
  </div>` : ''}
  ${dayKeys.length ? dayKeys.map((dk) => {
    const list = days[dk];
    const dExp = sum(list.filter((x) => x.type === 'expense'));
    return `<div class="day-head"><span>${fmtMD(dk)}</span><span>${dExp ? `지출 ${won(dExp)}` : ''}</span></div>
      <div class="card">${list.map((x) => `<button class="list-item" data-action="ledger-edit" data-id="${x.id}">
        <span class="li-main"><b>${esc(x.cat)}</b>${x.memo ? `<small>${esc(x.memo)}</small>` : ''}</span>
        <span class="li-right ${x.type === 'income' ? 'income' : ''}">${x.type === 'income' ? '+' : '−'}${won(x.amount)}</span></button>`).join('')}</div>`;
  }).join('') : emptyBox('이 달의 기록이 없어요', '아래 + 버튼으로 수입·지출을 기록하세요.')}`;
}
function catOptions(type, sel) { return CATS[type].map((c) => `<option ${c === sel ? 'selected' : ''}>${c}</option>`).join(''); }
function openLedgerForm(id) {
  const rec = id ? state.ledger.find((x) => x.id === id) : null;
  const defDate = ui.moneyMonth === today().slice(0, 7) ? today() : `${ui.moneyMonth}-01`;
  const d = rec || { type: 'expense', date: defDate, amount: '', cat: '식비', memo: '' };
  openSheet(rec ? '기록 수정' : '수입·지출 기록', `
  <form class="form" data-form="ledger">
    <input type="hidden" name="id" value="${esc(rec ? rec.id : '')}">
    <div class="seg">
      <label><input type="radio" name="type" value="expense" data-change="ledger-type" ${d.type === 'expense' ? 'checked' : ''}><span>지출</span></label>
      <label><input type="radio" name="type" value="income" data-change="ledger-type" ${d.type === 'income' ? 'checked' : ''}><span>수입</span></label>
    </div>
    <label>금액(원)<input name="amount" inputmode="numeric" required data-money placeholder="0" value="${d.amount ? Number(d.amount).toLocaleString('ko-KR') : ''}"></label>
    <div class="row2">
      <label>날짜<input type="date" name="date" required value="${esc(d.date)}"></label>
      <label>분류<select name="cat" id="ledger-cat">${catOptions(d.type, d.cat)}</select></label>
    </div>
    <label>메모<input name="memo" maxlength="60" value="${esc(d.memo)}" placeholder="예: 점심 김치찌개"></label>
    <div class="form-actions">
      ${rec ? `<button type="button" class="btn danger" data-action="ledger-del" data-id="${rec.id}">삭제</button>` : ''}
      <button class="btn primary">저장</button>
    </div>
  </form>`);
}

/* ============ 설정 ============ */
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
function renderSettings() {
  const s = state.settings;
  const hasPin = !!s.pinHash;
  return `
  <div class="card">
    <h3>기본</h3>
    <div class="set-row"><div><b>호칭</b><small>${s.name ? esc(s.name) + '님' : '설정 안 함'}</small></div>
      <button class="btn ghost sm" data-action="edit-name">변경</button></div>
    <div class="set-row"><div><b>아침 브리핑 링크</b><small>${s.briefUrl ? '연결됨 (이 기기에만 저장)' : '연결 안 함'}</small></div>
      <button class="btn ghost sm" data-action="edit-brief">${s.briefUrl ? '변경' : '연결'}</button></div>
  </div>

  <div class="card">
    <h3>잠금</h3>
    <div class="set-row"><div><b>PIN 잠금</b><small>${hasPin ? '사용 중 (6자리)' : '사용 안 함'}</small></div>
      <div class="set-actions">
        ${hasPin ? '<button class="btn ghost sm" data-action="pin-change">변경</button><button class="btn danger sm" data-action="pin-remove">해제</button>'
          : '<button class="btn primary sm" data-action="pin-set">설정</button>'}
      </div></div>
    ${hasPin ? `<div class="set-row"><div><b>앱을 나갔다 오면 잠금</b><small>다른 앱으로 전환하면 다시 PIN을 물어요</small></div>
      <button class="switch ${s.lockOnHide ? 'on' : ''}" data-action="toggle-lockhide" role="switch" aria-checked="${s.lockOnHide}" aria-label="나갔다 오면 잠금"></button></div>
    <div class="set-row"><div><b>지금 잠그기</b></div><button class="btn ghost sm" data-action="lock-now">잠금</button></div>` : ''}
    <p class="muted small" style="margin:8px 0 0">PIN은 이 기기 화면을 가리는 잠금이에요. Face ID는 2단계(네이티브 앱)에서 붙일 예정이에요.</p>
  </div>

  <div class="card">
    <h3>백업</h3>
    <p class="muted small" style="margin:0 0 10px">데이터는 이 기기에만 저장돼요. 기기를 바꾸거나 Safari 데이터를 지우기 전에 백업 파일을 iCloud Drive 등에 보관하세요. 백업 파일에는 기록 내용이 그대로 들어 있으니 공유하지 마세요.</p>
    <div class="row2">
      <button class="btn ghost" data-action="export">백업 내보내기</button>
      <button class="btn ghost" data-action="import">백업 불러오기</button>
    </div>
  </div>

  <div class="card">
    <h3>동기화</h3>
    <div class="set-row"><div><b>Gist 저장소</b><small>${syncOn() ? `연결됨 · ${esc(syncCfg.gistId.slice(0, 8))}…` : '연결 안 함'}</small></div>
      <span class="badge ${syncOn() ? 'ok' : ''}">${syncOn() ? '연결됨' : '미연결'}</span></div>
    <div class="set-row"><div><b>마지막 동기화</b><small>${syncOn() ? fmtWhen(syncCfg.lastSyncAt) : '—'}</small></div></div>
    <form class="inline-form" data-form="sync">
      <input name="gistId" maxlength="200" placeholder="Gist ID 또는 주소" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" value="${syncOn() ? esc(syncCfg.gistId) : ''}">
      <button class="btn primary sm">저장</button>
    </form>
    <div class="row2" style="margin-top:8px">
      <button class="btn ghost" data-action="sync-now"${syncOn() ? '' : ' disabled'}>지금 동기화</button>
      <button class="btn ghost" data-action="sync-off"${syncOn() ? '' : ' disabled'}>연결 해제</button>
    </div>
    <p class="muted small" style="margin:10px 0 0">비공개 Gist에 올려 둔 <b>${GIST_FILE}</b> 파일을 읽어 와요. Gist 쪽이 더 새로울 때만 이 기기 기록을 바꾸고, PIN·잠금 설정은 그대로 둡니다. 이 기기에서 고친 내용은 Gist로 올라가지 않아요.</p>
  </div>

  <div class="card">
    <h3>아이폰 홈 화면에 추가</h3>
    ${isStandalone() ? '<p class="small" style="margin:0"><span class="badge ok">홈 화면 앱으로 실행 중</span></p>' : `
    <ol class="steps">
      <li>Safari에서 이 주소를 엽니다.</li>
      <li>아래쪽 <b>공유</b> 버튼(네모에 위쪽 화살표)을 누릅니다.</li>
      <li><b>홈 화면에 추가</b>를 누르면 전체화면 앱으로 실행돼요.</li>
    </ol>`}
  </div>

  <div class="card">
    <h3>데이터</h3>
    <p class="muted small" style="margin:0 0 10px">일정 ${state.events.length} · 할 일 ${state.todos.length} · 서류 ${state.docs.length} · 인바디 ${state.inbody.length} · 가계부 ${state.ledger.length}건</p>
    <button class="btn danger block" data-action="wipe">모든 데이터 삭제</button>
  </div>
  <p class="muted center small">피클 비서 v${APP_VERSION} · 개인용</p>`;
}

/* ---------- 백업 ---------- */
async function exportBackup() {
  const data = JSON.parse(JSON.stringify(state));
  data.settings.pinHash = null; data.settings.pinSalt = null;   // PIN 정보는 백업에서 뺀다
  data.exportedAt = new Date().toISOString();
  const name = `pickle-backup-${today()}.json`;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  try {
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: '피클 비서 백업' });
      return;
    }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
$('#import-file').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const obj = JSON.parse(await f.text());
    if (!obj || typeof obj !== 'object' || !('settings' in obj)) throw new Error('형식');
    if (!confirm('지금 기기의 데이터를 백업 파일 내용으로 바꿀까요? 현재 데이터는 사라져요.')) return;
    const cur = state.settings;
    state = normalize(obj);
    state.settings.pinHash = cur.pinHash; state.settings.pinSalt = cur.pinSalt; state.settings.lockOnHide = cur.lockOnHide;
    save(); render(); toast('백업을 불러왔어요');
  } catch (err) { toast('백업 파일을 읽지 못했어요'); }
});

/* ---------- PIN 잠금 ---------- */
const lock = { mode: null, buf: '', first: '', fails: 0, until: 0 };
function showLock(mode, msg) {
  lock.mode = mode; lock.buf = '';
  $('#lock').hidden = false;
  $('#lock-msg').textContent = msg;
  $('#lock-cancel').classList.toggle('invisible', mode === 'unlock');
  updateDots();
}
function hideLock() { $('#lock').hidden = true; lock.mode = null; lock.buf = ''; lock.first = ''; }
function updateDots() {
  $('#lock-dots').innerHTML = Array.from({ length: PIN_LEN }, (_, i) => `<i class="${i < lock.buf.length ? 'on' : ''}"></i>`).join('');
}
function shake() {
  const el = $('#lock-dots');
  el.classList.remove('shake'); void el.offsetWidth; el.classList.add('shake');
  if (navigator.vibrate) navigator.vibrate(80);
}
const hashPin = (pin, salt) => sha256(`${salt}:${pin}`);
const checkPin = (pin) => hashPin(pin, state.settings.pinSalt) === state.settings.pinHash;
function pinKey(k) {
  if (!lock.mode) return;
  if (k === 'cancel') { if (lock.mode !== 'unlock') hideLock(); return; }
  if (Date.now() < lock.until) { $('#lock-msg').textContent = `잠시 후 다시 시도하세요 (${Math.ceil((lock.until - Date.now()) / 1000)}초)`; return; }
  if (k === 'del') lock.buf = lock.buf.slice(0, -1);
  else if (lock.buf.length < PIN_LEN) lock.buf += k;
  updateDots();
  if (lock.buf.length === PIN_LEN) setTimeout(submitPin, 120);
}
function wrongPin() {
  lock.fails++; lock.buf = ''; shake();
  if (lock.fails >= 5) { lock.fails = 0; lock.until = Date.now() + 30000; $('#lock-msg').textContent = '5회 틀렸어요. 30초 후 다시 시도하세요'; }
  else $('#lock-msg').textContent = `PIN이 맞지 않아요 (${lock.fails}/5)`;
  updateDots();
}
function submitPin() {
  const p = lock.buf;
  if (p.length !== PIN_LEN) return;
  switch (lock.mode) {
    case 'unlock':
      if (checkPin(p)) { lock.fails = 0; hideLock(); } else wrongPin();
      break;
    case 'verify-change':
      if (checkPin(p)) { lock.fails = 0; showLock('set', '새 PIN 6자리를 입력하세요'); } else wrongPin();
      break;
    case 'verify-remove':
      if (checkPin(p)) {
        lock.fails = 0; state.settings.pinHash = null; state.settings.pinSalt = null;
        save(); hideLock(); render(); toast('PIN 잠금을 해제했어요');
      } else wrongPin();
      break;
    case 'set':
      lock.first = p; lock.mode = 'confirm'; lock.buf = '';
      $('#lock-msg').textContent = '한 번 더 입력하세요'; updateDots();
      break;
    case 'confirm':
      if (p === lock.first) {
        const salt = randHex(16);
        state.settings.pinSalt = salt; state.settings.pinHash = hashPin(p, salt);
        save(); hideLock(); render(); toast('PIN을 설정했어요');
      } else {
        lock.first = ''; lock.mode = 'set'; lock.buf = ''; shake();
        $('#lock-msg').textContent = 'PIN이 일치하지 않아요. 새 PIN을 다시 입력하세요'; updateDots();
      }
      break;
  }
}
$('#lock').addEventListener('click', (e) => { const b = e.target.closest('[data-key]'); if (b) pinKey(b.dataset.key); });
document.addEventListener('keydown', (e) => {
  if ($('#lock').hidden) { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet(); return; }
  if (/^[0-9]$/.test(e.key)) pinKey(e.key);
  else if (e.key === 'Backspace') pinKey('del');
  else if (e.key === 'Escape') pinKey('cancel');
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.settings.pinHash && state.settings.lockOnHide && lock.mode !== 'unlock') {
    closeSheet();
    showLock('unlock', 'PIN을 입력하세요');
  }
});

/* ---------- 클릭 동작 ---------- */
const ACTIONS = {
  go: (d) => { closeSheet(); if (location.hash.slice(1) === d.view) render(); else location.hash = d.view; },
  'close-sheet': () => closeSheet(),

  'todo-toggle': (d) => { const x = state.todos.find((t) => t.id === d.id); if (x) { x.done = !x.done; x.doneAt = x.done ? Date.now() : null; save(); render(); } },
  'todo-del': (d) => { removeItem('todos', d.id); save(); render(); },
  'todo-clear': () => { state.todos = state.todos.filter((t) => !t.done); save(); render(); },

  'event-add': (d) => openEventForm(null, d.date),
  'event-edit': (d) => openEventForm(d.id),
  'event-del': (d) => { if (confirm('이 일정을 삭제할까요?')) { removeItem('events', d.id); save(); closeSheet(); render(); toast('삭제했어요'); } },
  'cal-move': (d) => { ui.calMonth = shiftMonth(ui.calMonth, Number(d.n)); render(); },
  'cal-today': () => { ui.calSel = today(); ui.calMonth = ui.calSel.slice(0, 7); render(); },
  'cal-pick': (d) => { ui.calSel = d.date; render(); },

  'doc-edit': (d) => openDocForm(d.id),
  'doc-del': (d) => { if (confirm('이 서류 항목을 삭제할까요? (원본 파일에는 영향이 없어요)')) { removeItem('docs', d.id); save(); closeSheet(); render(); toast('삭제했어요'); } },

  metric: (d) => { ui.metric = d.m; render(); },
  'inbody-edit': (d) => openInbodyForm(d.id),
  'inbody-del': (d) => { if (confirm('이 기록을 삭제할까요?')) { removeItem('inbody', d.id); save(); closeSheet(); render(); toast('삭제했어요'); } },

  'money-move': (d) => { ui.moneyMonth = shiftMonth(ui.moneyMonth, Number(d.n)); render(); },
  'ledger-edit': (d) => openLedgerForm(d.id),
  'ledger-del': (d) => { if (confirm('이 기록을 삭제할까요?')) { removeItem('ledger', d.id); save(); closeSheet(); render(); toast('삭제했어요'); } },

  'edit-name': () => openSheet('호칭 변경', `
    <form class="form" data-form="name">
      <label>호칭<input name="name" maxlength="12" required value="${esc(state.settings.name)}"></label>
      <div class="form-actions"><button class="btn primary">저장</button></div>
    </form>`),
  'edit-brief': () => openSheet('아침 브리핑 링크', `
    <form class="form" data-form="brief">
      <label>Notion 페이지 주소<input name="url" type="url" inputmode="url" maxlength="400" value="${esc(state.settings.briefUrl || '')}" placeholder="https://www.notion.so/..."></label>
      <p class="muted small" style="margin:0">주소는 이 기기에만 저장돼요. 비우고 저장하면 연결이 해제돼요.</p>
      <div class="form-actions"><button class="btn primary">저장</button></div>
    </form>`),
  'pin-set': () => showLock('set', '새 PIN 6자리를 입력하세요'),
  'pin-change': () => showLock('verify-change', '현재 PIN을 입력하세요'),
  'pin-remove': () => showLock('verify-remove', '해제하려면 현재 PIN을 입력하세요'),
  'toggle-lockhide': () => { state.settings.lockOnHide = !state.settings.lockOnHide; save(); render(); },
  'lock-now': () => showLock('unlock', 'PIN을 입력하세요'),
  'sync-now': () => { if (!syncOn()) return toast('먼저 Gist를 연결하세요'); syncNow({ manual: true }); },
  'sync-off': () => {
    if (!confirm('이 기기의 Gist 연결을 해제할까요? 이 기기에 있는 기록은 그대로 남아요.')) return;
    syncCfg = { gistId: '', lastSyncAt: 0, checkedAt: 0 }; saveSync(); render(); toast('연결을 해제했어요');
  },
  export: () => exportBackup(),
  import: () => $('#import-file').click(),
  wipe: () => {
    if (!confirm('모든 기록(일정·할 일·서류·인바디·가계부)과 PIN 설정을 지울까요?')) return;
    if (!confirm('정말 삭제할까요? 백업이 없으면 되돌릴 수 없어요.')) return;
    try { localStorage.removeItem(KEY); } catch (e) { /* 무시 */ }
    state = defaultState(); render(); toast('모든 데이터를 삭제했어요');
  }
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.closest('#lock')) return;
  const fn = ACTIONS[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el.dataset, el); }
});

/* ---------- 폼 저장 ---------- */
const FORMS = {
  todo: (f) => {
    const text = (f.elements.text.value || '').trim();
    if (!text) return;
    state.todos.push({ id: uid(), text, done: false, created: Date.now() });
    save(); render();
    const input = document.querySelector('[data-form="todo"] input');
    if (input) input.focus();
  },
  event: (f) => {
    const v = formObj(f);
    if (!v.title.trim()) return formError(f, '제목을 입력하세요.');
    const rec = { id: v.id || uid(), title: v.title.trim(), date: v.date, time: v.time || '', memo: (v.memo || '').trim() };
    upsert('events', rec); save(); closeSheet();
    ui.calSel = rec.date; ui.calMonth = rec.date.slice(0, 7);
    render(); toast('일정을 저장했어요');
  },
  doc: (f) => {
    const v = formObj(f);
    const text = [v.name, v.location, v.memo].join(' ');
    if (SENSITIVE.some((re) => re.test(text))) return formError(f, '주민등록번호·여권번호 같은 고유식별번호로 보이는 내용이 있어요. 번호는 저장하지 않아요.');
    const link = (v.link || '').trim();
    if (link && !/^https:\/\/[^\s]+$/i.test(link)) return formError(f, '발급처 링크는 https:// 로 시작하는 주소만 넣을 수 있어요.');
    if (v.issued && v.expiry && v.expiry < v.issued) return formError(f, '만료일이 발급일보다 빨라요.');
    const rec = { id: v.id || uid(), kind: v.kind, name: (v.name || '').trim() || v.kind, issued: v.issued || '', expiry: v.expiry || '', location: (v.location || '').trim(), link, memo: (v.memo || '').trim() };
    upsert('docs', rec); save(); closeSheet(); render(); toast('서류를 저장했어요');
  },
  inbody: (f) => {
    const v = formObj(f);
    const n = (s) => (s === '' || s == null ? null : Math.round(parseFloat(s) * 10) / 10);
    const rec = { id: v.id || uid(), date: v.date, weight: n(v.weight), muscle: n(v.muscle), fat: n(v.fat), memo: (v.memo || '').trim() };
    if (rec.weight == null || isNaN(rec.weight)) return formError(f, '체중을 입력하세요.');
    upsert('inbody', rec); save(); closeSheet(); render(); toast('기록했어요');
  },
  ledger: (f) => {
    const v = formObj(f);
    const amount = parseInt(String(v.amount).replace(/[^\d]/g, ''), 10);
    if (!amount || amount <= 0) return formError(f, '금액을 입력하세요.');
    const rec = { id: v.id || uid(), type: v.type === 'income' ? 'income' : 'expense', date: v.date, amount, cat: v.cat, memo: (v.memo || '').trim() };
    upsert('ledger', rec); save(); closeSheet();
    ui.moneyMonth = rec.date.slice(0, 7); render(); toast('기록했어요');
  },
  brief: (f) => {
    const url = (f.elements.url.value || '').trim();
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) return formError(f, 'https:// 로 시작하는 주소만 넣을 수 있어요.');
    state.settings.briefUrl = url; save(); closeSheet(); render();
    toast(url ? '브리핑을 연결했어요' : '연결을 해제했어요');
  },
  name: (f) => {
    const name = (f.elements.name.value || '').trim();
    if (!name) return;
    state.settings.name = name; save(); closeSheet(); render(); toast('호칭을 바꿨어요');
  },
  sync: (f) => {
    const id = gistIdOf(f.elements.gistId.value);
    if (!id) return formError(f, 'Gist ID(또는 Gist 주소)를 넣어 주세요.');
    const changed = id !== syncCfg.gistId;
    syncCfg.gistId = id;
    if (changed) { syncCfg.lastSyncAt = 0; syncCfg.checkedAt = 0; }
    saveSync(); render();
    toast(changed ? 'Gist를 연결했어요' : 'Gist ID를 저장했어요');
    syncNow({ manual: true, force: changed });
  }
};
document.addEventListener('submit', (e) => {
  const f = e.target; const name = f.dataset.form;
  if (!name || !FORMS[name]) return;
  e.preventDefault(); FORMS[name](f);
});

/* ---------- 입력 보조 ---------- */
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.change === 'ledger-type') {
    const sel = $('#ledger-cat'); if (sel) sel.innerHTML = catOptions(el.value, CATS[el.value][0]);
  } else if (el.dataset.change === 'doc-kind') {
    const f = el.form; const preset = DOC_PRESETS.find((p) => p.k === el.value);
    const isPresetLink = !f.elements.link.value || DOC_PRESETS.some((p) => p.link && p.link === f.elements.link.value);
    if (preset && isPresetLink) f.elements.link.value = preset.link;
  }
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.hasAttribute('data-money')) {
    const digits = el.value.replace(/[^\d]/g, '').slice(0, 12);
    el.value = digits ? Number(digits).toLocaleString('ko-KR') : '';
  }
});

/* ---------- 시작 ---------- */
const linkedGist = takeGistParam();
if (linkedGist) {
  const id = gistIdOf(linkedGist);
  if (!id) toast('Gist 주소에서 ID를 찾지 못했어요');
  else { syncCfg.gistId = id; syncCfg.lastSyncAt = 0; syncCfg.checkedAt = 0; saveSync(); }
}
render();
if (state.settings.pinHash) showLock('unlock', 'PIN을 입력하세요');
if (syncOn()) syncNow({ quiet: !linkedGist, force: !!linkedGist });
// 자정을 넘기거나 오래 열어두면 '오늘' 기준을 다시 계산하고, Gist에 새 데이터가 있으면 받아온다
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (lock.mode !== 'unlock') render();
  syncNow({ quiet: true });
});

if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}
