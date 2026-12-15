// M1：能寫字的單頁
// 資料模型：stroke = { tool, color, width, points: [[x, y, pressure], ...] }
// 筆跡存成點列表（不是圖片），之後才能復原、擦除、縮放。

const canvas = document.getElementById('board');
const ctx = canvas.getContext('2d');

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

function drawStroke(stroke) {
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
  if (!e.target.closest('#toolbar')) e.preventDefault();
}, { passive: false });

updateButtons();
updateWidthDot();
updateEraserDot();
setTool('pen');
resize();
