// M1：書寫 + M2：自動存檔與備份 + M3：多頁與多筆記本
// 資料模型：stroke = { tool, color, width, points: [[x, y, pressure], ...] }
// 筆跡存成點列表（不是圖片），之後才能復原、擦除、縮放。

const canvas = document.getElementById('board');
const ctx = canvas.getContext('2d');
const mainCtx = ctx;

const COLORS = ['#111111', '#e53935', '#1e66f5', '#2e9d4a', '#f59e0b'];

const state = {
  tool: 'pen',
  color: COLORS[0],
  width: 3,
  eraserSize: 10,        // 橡皮擦半徑（和筆粗細分開）
  eraserMode: 'part',    // 'part' = 只擦畫過的部分；'stroke' = 碰到就刪整條
  anyInput: false, // false = 只有 Apple Pencil 能畫
};

let strokes = [];     // 目前頁面上的筆跡
let undoStack = [];   // 動作：{type:'add', stroke} | {type:'replace', before, after} | {type:'clear', strokes}
let redoStack = [];
let current = null;   // 正在畫的筆跡
let activePointerId = null;
let erased = null;    // 一次橡皮擦手勢開始前的筆跡快照

// ---------- 畫布尺寸（支援高解析螢幕） ----------
function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(window.innerWidth * dpr);
  canvas.height = Math.round(window.innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redraw();
}
window.addEventListener('resize', resize);

// ---------- 繪製 ----------
function pointWidth(stroke, p) {
  // 有壓力資料就依壓力調整粗細；沒有（手指/滑鼠 pressure 為 0 或 0.5）就用固定粗細
  const pr = p[2];
  if (pr > 0 && pr !== 0.5) return stroke.width * (0.4 + pr * 1.2);
  return stroke.width;
}

function drawStroke(stroke, ctx = mainCtx) {
  const pts = stroke.points;
  if (!pts.length) return;
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], pointWidth(stroke, pts[0]) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  // 以中點做二次貝茲曲線平滑；每段用該段的粗細畫，才有壓力變化
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1], p1 = pts[i];
    const m0 = i === 1 ? p0 : mid(pts[i - 2], p0);
    const m1 = i === pts.length - 1 ? p1 : mid(p0, p1);
    ctx.lineWidth = (pointWidth(stroke, p0) + pointWidth(stroke, p1)) / 2;
    ctx.beginPath();
    ctx.moveTo(m0[0], m0[1]);
    ctx.quadraticCurveTo(p0[0], p0[1], m1[0], m1[1]);
    ctx.stroke();
  }
}
function mid(a, b) { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }

function redraw() {
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  for (const s of strokes) drawStroke(s);
  if (current) drawStroke(current);
}

// ---------- 輸入（Pointer Events） ----------
function isEraser() { return state.tool === 'eraser'; }

function accepts(e) {
  return state.anyInput || e.pointerType === 'pen';
}

canvas.addEventListener('pointerdown', (e) => {
  if (!accepts(e) || activePointerId !== null) return;
  e.preventDefault();
  activePointerId = e.pointerId;
  canvas.setPointerCapture(e.pointerId);

  if (state.tool === 'pen') {
    current = { tool: 'pen', color: state.color, width: state.width, points: [pt(e)] };
  } else {
    erased = strokes.slice(); // 擦除前的快照，供復原用
    lastEraser = null;
    eraseAt(e.clientX, e.clientY);
  }
  redraw();
});

canvas.addEventListener('pointermove', (e) => {
  if (e.pointerId !== activePointerId) return;
  e.preventDefault();
  // 合併事件讓高頻率的 Pencil 筆跡更滑順
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of (events.length ? events : [e])) {
    if (state.tool === 'pen' && current) {
      const p = pt(ev);
      const last = current.points[current.points.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.5) current.points.push(p);
    } else if (isEraser()) {
      eraseAt(ev.clientX, ev.clientY);
    }
  }
  redraw();
});

function endStroke(e) {
  if (e.pointerId !== activePointerId) return;
  activePointerId = null;
  if (state.tool === 'pen' && current) {
    strokes.push(current);
    pushUndo({ type: 'add', stroke: current });
    current = null;
  } else if (isEraser() && erased) {
    if (strokes.length !== erased.length || strokes.some((x, i) => x !== erased[i])) {
      pushUndo({ type: 'replace', before: erased, after: strokes.slice() });
    }
  }
  erased = null;
  lastEraser = null;
  redraw();
}
canvas.addEventListener('pointerup', endStroke);
canvas.addEventListener('pointercancel', endStroke);

// 防止 iPad 長按選取、右鍵選單
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

function pt(e) {
  return [e.clientX, e.clientY, e.pressure];
}

// ---------- 橡皮擦：只擦掉橡皮擦畫過的部分 ----------
let lastEraser = null;

function eraseAt(x, y) {
  const from = lastEraser || [x, y];
  lastEraser = [x, y];
  const next = [];
  let changed = false;
  for (const s of strokes) {
    const pieces = eraseFromStroke(s, from, [x, y]);
    if (pieces === null) next.push(s);
    else { changed = true; next.push(...pieces); }
  }
  if (changed) strokes = next;
}

// 沒碰到回傳 null；否則回傳剩下的筆跡片段（可能是 0 個、1 個或多個）
function eraseFromStroke(s, a, b) {
  const rr = state.eraserSize + s.width / 2;
  const hit = (p) => distToSegment(p[0], p[1], a, b) <= rr;
  if (s.points.length === 1) return hit(s.points[0]) ? [] : null;
  // 先快速檢查有沒有碰到（線段與橡皮擦軌跡）
  let touched = false;
  for (let i = 0; i < s.points.length && !touched; i++) {
    if (hit(s.points[i])) touched = true;
    else if (i > 0 && segmentsNear(s.points[i - 1], s.points[i], a, b, rr)) touched = true;
  }
  if (!touched) return null;
  if (state.eraserMode === 'stroke') return [];

  const pts = densify(s.points, 2);
  const pieces = [];
  let run = [];
  for (const p of pts) {
    if (hit(p)) {
      if (run.length > 1) pieces.push({ ...s, points: run });
      run = [];
    } else run.push(p);
  }
  if (run.length > 1) pieces.push({ ...s, points: run });
  return pieces;
}

// 線段 p-q 與線段 a-b 的最近距離是否 <= r（用取樣近似）
function segmentsNear(p, q, a, b, r) {
  const n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 3));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    if (distToSegment(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, a, b) <= r) return true;
  }
  return false;
}

// 在點與點之間補點，讓切斷位置更精準
function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1], q = pts[i];
    const n = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / step);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
    }
    out.push(q);
  }
  return out;
}
function distToSegment(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((x - a[0]) * dx + (y - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}

// ---------- 復原 / 重做 ----------
function pushUndo(action) {
  undoStack.push(action);
  redoStack = [];
  updateButtons();
  scheduleSave();
}

function undo() {
  const a = undoStack.pop();
  if (!a) return;
  if (a.type === 'add') {
    strokes.splice(strokes.indexOf(a.stroke), 1);
  } else if (a.type === 'replace') {
    strokes = a.before.slice();
  } else if (a.type === 'clear') {
    strokes = a.strokes.slice();
  }
  redoStack.push(a);
  updateButtons();
  redraw();
  scheduleSave();
}

function redo() {
  const a = redoStack.pop();
  if (!a) return;
  if (a.type === 'add') {
    strokes.push(a.stroke);
  } else if (a.type === 'replace') {
    strokes = a.after.slice();
  } else if (a.type === 'clear') {
    strokes = [];
  }
  undoStack.push(a);
  updateButtons();
  redraw();
  scheduleSave();
}

function clearAll() {
  if (!strokes.length) return;
  if (!confirm('清除整頁？（可以按「復原」救回）')) return;
  pushUndo({ type: 'clear', strokes: strokes.slice() });
  strokes = [];
  redraw();
}

// ---------- 工具列 ----------
const $ = (id) => document.getElementById(id);

function setTool(t, mode) {
  state.tool = t;
  if (mode) state.eraserMode = mode;
  const er = t === 'eraser';
  $('pen').classList.toggle('active', t === 'pen');
  $('eraser').classList.toggle('active', er && state.eraserMode === 'part');
  $('strokeEraser').classList.toggle('active', er && state.eraserMode === 'stroke');
  $('penSize').hidden = er;
  $('eraserSize').hidden = !er;
  canvas.style.cursor = er ? 'none' : 'crosshair';
  if (!er) ring.style.display = 'none';
}

// 橡皮擦範圍提示圈
const ring = $('ring');
function updateRing(e) {
  if (!isEraser() || (e.pointerType !== 'pen' && !state.anyInput)) { ring.style.display = 'none'; return; }
  const d = state.eraserSize * 2;
  ring.style.cssText = `display:block;width:${d}px;height:${d}px;left:${e.clientX}px;top:${e.clientY}px`;
}
canvas.addEventListener('pointermove', updateRing);
canvas.addEventListener('pointerdown', updateRing);
canvas.addEventListener('pointerleave', () => { ring.style.display = 'none'; });
canvas.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') ring.style.display = 'none'; });

function updateEraserDot() {
  const d = Math.min(40, state.eraserSize * 2);
  $('eraserDot').innerHTML = `<i style="width:${d}px;height:${d}px"></i>`;
}

function updateButtons() {
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
}

function updateWidthDot() {
  const d = Math.min(40, Math.max(2, state.width));
  $('widthDot').innerHTML = `<i style="width:${d}px;height:${d}px;background:${state.color}"></i>`;
}

for (const c of COLORS) {
  const el = document.createElement('div');
  el.className = 'swatch' + (c === state.color ? ' active' : '');
  el.style.background = c;
  el.addEventListener('click', () => {
    state.color = c;
    setTool('pen');
    document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === el));
    updateWidthDot();
  });
  $('colors').appendChild(el);
}

$('pen').addEventListener('click', () => setTool('pen'));
$('eraser').addEventListener('click', () => setTool('eraser', 'part'));
$('strokeEraser').addEventListener('click', () => setTool('eraser', 'stroke'));
$('eraserWidth').addEventListener('input', (e) => { state.eraserSize = parseFloat(e.target.value); updateEraserDot(); });
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('clear').addEventListener('click', clearAll);
$('width').addEventListener('input', (e) => { state.width = parseFloat(e.target.value); updateWidthDot(); });
$('anyInput').addEventListener('change', (e) => { state.anyInput = e.target.checked; });

// 鍵盤快捷鍵（桌機測試用）
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  }
});

// 阻擋 iOS 手勢縮放與頁面捲動
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(ev, (e) => e.preventDefault());
}
document.addEventListener('touchmove', (e) => {
  if (!e.target.closest('#toolbar, #sidebar')) e.preventDefault();
}, { passive: false });


// ---------- M2/M3：儲存（IndexedDB） ----------
// notebooks：{ id, name, createdAt, pageIds[], lastPageId }（pageIds 的順序就是頁面順序）
// pages：{ id, notebookId, background, strokes }
const DB_NAME = 'guitar-notes';
const LEGACY_PAGE_ID = 'page-1'; // M1/M2 時代的單頁
let dbPromise = null;
let saveTimer = null;
let dirty = false;

let notebooks = [];
let nb = null;          // 目前筆記本
let pageId = null;      // 目前頁面 id
const thumbCache = new Map(); // pageId -> 縮圖 canvas

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('notebooks')) db.createObjectStore('notebooks', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function idb(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const dbGet = (store, id) => idb(store, 'readonly', (s) => s.get(id));
const dbPut = (store, obj) => idb(store, 'readwrite', (s) => s.put(obj));
const dbDel = (store, id) => idb(store, 'readwrite', (s) => s.delete(id));
const dbAll = (store) => idb(store, 'readonly', (s) => s.getAll());

function setStatus(text, isError) {
  const el = $('saveStatus');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
}

function scheduleSave() {
  dirty = true;
  setStatus('未存檔…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 600);
}

async function saveNow() {
  clearTimeout(saveTimer);
  if (!dirty || !pageId) return;
  dirty = false;
  const id = pageId;
  try {
    // put 時 IndexedDB 會複製資料，所以之後筆跡再變動不會影響這次存檔
    await dbPut('pages', { id, notebookId: nb.id, background: 'blank', strokes });
    thumbCache.delete(id);
    if (!sidebar.hidden) renderThumbs();
    if (!dirty) setStatus('已存檔 ✓');
  } catch (err) {
    dirty = true;
    setStatus('存檔失敗！', true);
    console.error('存檔失敗', err);
  }
}

// 切到背景或關閉頁面前立刻存（iPad Safari 不保證會觸發 beforeunload）
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
window.addEventListener('pagehide', saveNow);

// ---------- M3：筆記本與頁面 ----------
const sidebar = $('sidebar');

async function newPageRecord(notebookId) {
  const p = { id: uid(), notebookId, background: 'blank', strokes: [] };
  await dbPut('pages', p);
  return p;
}

async function newNotebook(name) {
  const n = { id: uid(), name, createdAt: Date.now(), pageIds: [], lastPageId: null };
  const p = await newPageRecord(n.id);
  n.pageIds.push(p.id);
  n.lastPageId = p.id;
  await dbPut('notebooks', n);
  notebooks.push(n);
  return n;
}

async function init() {
  try {
    notebooks = (await dbAll('notebooks')).sort((a, b) => a.createdAt - b.createdAt);
    if (!notebooks.length) {
      // 第一次使用，或從 M2 升級：把舊的單頁收進預設筆記本
      const legacy = await dbGet('pages', LEGACY_PAGE_ID);
      if (legacy) {
        const n = { id: uid(), name: '我的筆記本', createdAt: Date.now(), pageIds: [legacy.id], lastPageId: legacy.id };
        await dbPut('pages', { ...legacy, notebookId: n.id });
        await dbPut('notebooks', n);
        notebooks.push(n);
      } else {
        await newNotebook('我的筆記本');
      }
    }
    const savedId = localStorage.getItem('currentNotebook');
    await openNotebook(notebooks.find((n) => n.id === savedId) || notebooks[0]);
  } catch (err) {
    setStatus('讀取失敗！', true);
    console.error('讀取失敗', err);
  }
  // 請瀏覽器盡量不要自動清除本站資料
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

async function openNotebook(n) {
  await saveNow();
  nb = n;
  localStorage.setItem('currentNotebook', n.id);
  await loadPage(n.pageIds.includes(n.lastPageId) ? n.lastPageId : n.pageIds[0]);
}

async function loadPage(id) {
  await saveNow();
  let p = await dbGet('pages', id);
  if (!p) p = await newPageRecord(nb.id);
  pageId = p.id;
  strokes = Array.isArray(p.strokes) ? p.strokes : [];
  undoStack = []; redoStack = []; current = null; erased = null; activePointerId = null;
  if (nb.lastPageId !== pageId) { nb.lastPageId = pageId; await dbPut('notebooks', nb); }
  updateButtons();
  redraw();
  updatePageUI();
  setStatus('');
}

function pageIndex() { return nb.pageIds.indexOf(pageId); }

function updatePageUI() {
  $('pageNum').textContent = `${pageIndex() + 1}/${nb.pageIds.length}`;
  $('prevPage').disabled = pageIndex() <= 0;
  $('nextPage').disabled = pageIndex() >= nb.pageIds.length - 1;
  const sel = $('nbSelect');
  sel.innerHTML = '';
  for (const n of notebooks) {
    const o = document.createElement('option');
    o.value = n.id; o.textContent = n.name;
    sel.appendChild(o);
  }
  sel.value = nb.id;
  if (!sidebar.hidden) renderThumbs();
}

async function gotoPage(i) {
  if (i < 0 || i >= nb.pageIds.length || nb.pageIds[i] === pageId) return;
  await loadPage(nb.pageIds[i]);
}

async function addPage() {
  await saveNow();
  const p = await newPageRecord(nb.id);
  nb.pageIds.splice(pageIndex() + 1, 0, p.id);
  await dbPut('notebooks', nb);
  await loadPage(p.id);
}

async function deletePage() {
  const msg = nb.pageIds.length > 1 ? '刪除這一頁？（無法復原）' : '這是最後一頁，會清空內容並保留空白頁。繼續？';
  if (!confirm(msg)) return;
  if (nb.pageIds.length === 1) {
    strokes = []; undoStack = []; redoStack = [];
    updateButtons(); redraw(); scheduleSave();
    return;
  }
  const i = pageIndex();
  const old = pageId;
  dirty = false; // 這頁要刪了，不用存
  nb.pageIds.splice(i, 1);
  await dbPut('notebooks', nb);
  await dbDel('pages', old);
  thumbCache.delete(old);
  pageId = null;
  await loadPage(nb.pageIds[Math.min(i, nb.pageIds.length - 1)]);
}

async function createNotebook() {
  const name = (prompt('新筆記本名稱：', '新筆記本') || '').trim();
  if (!name) return;
  await saveNow();
  const n = await newNotebook(name);
  await openNotebook(n);
}

async function renameNotebook() {
  const name = (prompt('筆記本名稱：', nb.name) || '').trim();
  if (!name) return;
  nb.name = name;
  await dbPut('notebooks', nb);
  updatePageUI();
}

async function deleteNotebook() {
  if (!confirm(`刪除筆記本「${nb.name}」和裡面全部 ${nb.pageIds.length} 頁？（無法復原，建議先匯出備份）`)) return;
  dirty = false;
  const gone = nb;
  for (const id of gone.pageIds) { await dbDel('pages', id); thumbCache.delete(id); }
  await dbDel('notebooks', gone.id);
  notebooks = notebooks.filter((n) => n !== gone);
  if (!notebooks.length) await newNotebook('我的筆記本');
  pageId = null;
  await openNotebook(notebooks[0]);
}

// ---------- 縮圖列表 ----------
const THUMB_W = 140;

async function makeThumb(id) {
  let sts;
  if (id === pageId) sts = strokes;
  else {
    const p = await dbGet('pages', id);
    sts = (p && p.strokes) || [];
  }
  const w = window.innerWidth, h = window.innerHeight;
  const dpr = 2;
  const c = document.createElement('canvas');
  c.width = THUMB_W * dpr;
  c.height = Math.round(THUMB_W * (h / w) * dpr);
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.scale(c.width / w, c.height / h);
  for (const s of sts) drawStroke(s, x);
  return c;
}

let thumbRun = 0;
async function renderThumbs() {
  const run = ++thumbRun;
  const box = $('thumbs');
  box.innerHTML = '';
  const cells = nb.pageIds.map((id, i) => {
    const cell = document.createElement('div');
    cell.className = 'thumb' + (id === pageId ? ' active' : '');
    const label = document.createElement('span');
    label.textContent = i + 1;
    cell.appendChild(label);
    cell.addEventListener('click', () => gotoPage(i));
    box.appendChild(cell);
    return { id, cell };
  });
  for (const { id, cell } of cells) {
    // 目前頁面的縮圖永遠重畫（內容可能剛改過）
    let c = id === pageId ? null : thumbCache.get(id);
    if (!c) { c = await makeThumb(id); if (id !== pageId) thumbCache.set(id, c); }
    if (run !== thumbRun) return; // 已經有更新的渲染
    cell.prepend(c);
  }
  const act = box.querySelector('.thumb.active');
  if (act) act.scrollIntoView({ block: 'nearest' });
}

$('sidebarBtn').addEventListener('click', () => {
  sidebar.hidden = !sidebar.hidden;
  $('sidebarBtn').classList.toggle('active', !sidebar.hidden);
  if (!sidebar.hidden) renderThumbs();
});
$('prevPage').addEventListener('click', () => gotoPage(pageIndex() - 1));
$('nextPage').addEventListener('click', () => gotoPage(pageIndex() + 1));
$('addPage').addEventListener('click', addPage);
$('delPage').addEventListener('click', deletePage);
$('nbSelect').addEventListener('change', (e) => openNotebook(notebooks.find((n) => n.id === e.target.value)));
$('nbNew').addEventListener('click', createNotebook);
$('nbRename').addEventListener('click', renameNotebook);
$('nbDelete').addEventListener('click', deleteNotebook);

// ---------- 匯出 / 匯入備份 ----------
// v2：{ app, version: 2, notebooks: [...], pages: [...] }（全部筆記本）
// v1：{ app, version: 1, pages: [{ strokes }] }（舊的單頁備份，取代目前這一頁）
async function exportBackup() {
  await saveNow();
  const data = {
    app: 'guitar-notes',
    version: 2,
    exportedAt: new Date().toISOString(),
    notebooks: await dbAll('notebooks'),
    pages: await dbAll('pages'),
  };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  a.href = url;
  a.download = `guitar-notes-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------- 匯出成圖片 / PDF ----------
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
const safeName = (s) => (s || 'notes').replace(/[\\/:*?"<>|]/g, '_');
const toBlob = (c, type, q) => new Promise((res) => c.toBlob(res, type, q));

// 把一頁的筆跡畫成白底的完整圖片（尺寸跟目前視窗一樣，解析度 2 倍）
async function renderPage(id) {
  const sts = id === pageId ? strokes : ((await dbGet('pages', id)) || {}).strokes || [];
  const w = window.innerWidth, h = window.innerHeight, k = 2;
  const c = document.createElement('canvas');
  c.width = w * k; c.height = h * k;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.scale(k, k);
  for (const s of sts) drawStroke(s, x);
  return c;
}

async function exportPng() {
  await saveNow();
  const c = await renderPage(pageId);
  downloadBlob(await toBlob(c, 'image/png'), `${safeName(nb.name)}-第${pageIndex() + 1}頁-${stamp()}.png`);
}

// 簡易 PDF：每頁放一張 JPEG（不需要外部套件，離線也能用）
async function exportPdf() {
  await saveNow();
  setStatus('製作 PDF…');
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let len = 0;
  const push = (d) => { const b = typeof d === 'string' ? enc.encode(d) : d; parts.push(b); len += b.length; };
  const obj = (n, body) => { offsets[n] = len; push(`${n} 0 obj\n`); body(); push('\nendobj\n'); };

  const ids = nb.pageIds.slice();
  const pw = 595.28, ph = +(pw * window.innerHeight / window.innerWidth).toFixed(2);
  const imgs = [];
  for (const id of ids) {
    const c = await renderPage(id);
    imgs.push({ data: new Uint8Array(await (await toBlob(c, 'image/jpeg', 0.92)).arrayBuffer()), w: c.width, h: c.height });
  }

  // 物件編號：1 目錄、2 頁面樹；第 i 頁用 3+3i（頁面）、4+3i（內容）、5+3i（圖片）
  push('%PDF-1.4\n');
  obj(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => push(`<< /Type /Pages /Count ${ids.length} /Kids [${ids.map((_, i) => `${3 + 3 * i} 0 R`).join(' ')}] >>`));
  imgs.forEach((im, i) => {
    const p = 3 + 3 * i;
    obj(p, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${p + 2} 0 R >> >> /Contents ${p + 1} 0 R >>`));
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(p + 1, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
    obj(p + 2, () => {
      push(`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.data.length} >>\nstream\n`);
      push(im.data);
      push('\nendstream');
    });
  });
  const total = 3 + 3 * ids.length;
  const xref = len;
  push(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let n = 1; n < total; n++) push(String(offsets[n]).padStart(10, '0') + ' 00000 n \n');
  push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  downloadBlob(new Blob(parts, { type: 'application/pdf' }), `${safeName(nb.name)}-${stamp()}.pdf`);
  setStatus('PDF 已匯出 ✓');
}

$('exportPng').addEventListener('click', () => exportPng().catch((e) => { setStatus('匯出失敗！', true); console.error(e); }));
$('exportPdf').addEventListener('click', () => exportPdf().catch((e) => { setStatus('匯出失敗！', true); console.error(e); }));

function validStrokes(list) {
  return Array.isArray(list) && list.every((s) =>
    s && typeof s.color === 'string' && typeof s.width === 'number' &&
    Array.isArray(s.points) && s.points.every((p) => Array.isArray(p) && p.length >= 2 && p.every((n) => typeof n === 'number')));
}
const fixPoints = (list) => list.map((s) => ({ ...s, points: s.points.map((p) => (p.length < 3 ? [p[0], p[1], 0.5] : p)) }));

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data || data.app !== 'guitar-notes' || !Array.isArray(data.pages)) throw new Error('格式不符');

    if (data.version >= 2) {
      if (!Array.isArray(data.notebooks) || !data.pages.every((p) => validStrokes(p.strokes))) throw new Error('格式不符');
      if (!confirm(`匯入 ${data.notebooks.length} 個筆記本（會新增進來，不會覆蓋現有的）。繼續？`)) return;
      await saveNow();
      const pageMap = new Map(data.pages.map((p) => [p.id, p]));
      let first = null;
      for (const src of data.notebooks) {
        const n = { id: uid(), name: src.name + '（匯入）', createdAt: Date.now(), pageIds: [], lastPageId: null };
        for (const pid of src.pageIds || []) {
          const sp = pageMap.get(pid);
          if (!sp) continue;
          const p = { id: uid(), notebookId: n.id, background: sp.background || 'blank', strokes: fixPoints(sp.strokes) };
          await dbPut('pages', p);
          n.pageIds.push(p.id);
        }
        if (!n.pageIds.length) n.pageIds.push((await newPageRecord(n.id)).id);
        n.lastPageId = n.pageIds[0];
        await dbPut('notebooks', n);
        notebooks.push(n);
        first = first || n;
      }
      if (first) await openNotebook(first);
      return;
    }

    const page = data.pages[0];
    if (!page || !validStrokes(page.strokes)) throw new Error('格式不符');
    if (strokes.length && !confirm('這是舊版單頁備份，會取代目前這一頁的內容（可以按「復原」救回）。繼續？')) return;
    const before = strokes.slice();
    strokes = fixPoints(page.strokes);
    pushUndo({ type: 'replace', before, after: strokes.slice() });
    redraw();
    saveNow();
  } catch (err) {
    alert('匯入失敗：這不是有效的備份檔。\n' + err.message);
  }
}

$('export').addEventListener('click', exportBackup);
$('import').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importBackup(f);
});

updateButtons();
updateWidthDot();
updateEraserDot();
setTool('pen');
resize();
init();
