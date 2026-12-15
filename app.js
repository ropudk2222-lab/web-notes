// M1：書寫 + M2：自動存檔與備份 + M3：多頁與多筆記本 + M4：背景模板、PDF 樂譜、套索、縮放平移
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
  stamp: 'chord',        // 印章種類：'chord' 和弦圖 | 'tab' 六線譜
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

// ---------- M4：檢視（縮放 / 平移） ----------
// 筆跡座標是「頁面座標」：螢幕座標 = 頁面座標 * view.s + (view.x, view.y)
const view = { s: 1, x: 0, y: 0 };
const MIN_ZOOM = 0.25, MAX_ZOOM = 8;
let meta = { background: 'blank' };  // 目前頁面：{ background, w, h, pdf }
let bgBitmap = null;                 // 目前頁面的 PDF 點陣圖
let selection = null;                // 套索選到的筆跡（Set）
let lasso = null;                    // 正在畫的套索路徑
let marquee = null;                  // 選取工具拉出的框：{ x0, y0, x1, y1 }
let dragSel = null;                  // 正在拖曳選取：{ sx, sy, dx, dy }
let stampPos = null;                 // 印章工具按住時的預覽位置（頁面座標）

const isFixed = (m) => m.background !== 'blank' && m.w > 0 && m.h > 0; // 有固定紙張大小的頁面
const toWorld = (cx, cy) => [(cx - view.x) / view.s, (cy - view.y) / view.s];
const clampZoom = (z) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));

function fitView() {
  if (isFixed(meta)) {
    view.s = clampZoom((window.innerWidth - 24) / meta.w);
    view.x = (window.innerWidth - meta.w * view.s) / 2;
    view.y = 70;
  } else { view.s = 1; view.x = 0; view.y = 0; }
  updateZoomUI();
}
function updateZoomUI() {
  const el = document.getElementById('zoomReset');
  if (el) el.textContent = Math.round(view.s * 100) + '%';
}
function zoomAt(cx, cy, factor) {
  const ns = clampZoom(view.s * factor);
  const w = toWorld(cx, cy);
  view.s = ns;
  view.x = cx - w[0] * ns;
  view.y = cy - w[1] * ns;
  updateZoomUI();
  redraw();
}

function selBounds() {
  if (!selection || !selection.size) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of selection) {
    const r = s.width / 2;
    for (const p of s.points) {
      if (p[0] - r < x0) x0 = p[0] - r;
      if (p[1] - r < y0) y0 = p[1] - r;
      if (p[0] + r > x1) x1 = p[0] + r;
      if (p[1] + r > y1) y1 = p[1] + r;
    }
  }
  return { x0, y0, x1, y1 };
}

function drawSelectionUI() {
  ctx.save();
  ctx.lineWidth = 1.5 / view.s;
  ctx.setLineDash([6 / view.s, 4 / view.s]);
  ctx.strokeStyle = '#3b6dff';
  if (lasso && lasso.length > 1) {
    ctx.beginPath();
    ctx.moveTo(lasso[0][0], lasso[0][1]);
    for (const p of lasso) ctx.lineTo(p[0], p[1]);
    ctx.stroke();
  }
  if (marquee) {
    ctx.fillStyle = 'rgba(59,109,255,0.07)';
    const mx = Math.min(marquee.x0, marquee.x1), my = Math.min(marquee.y0, marquee.y1);
    ctx.fillRect(mx, my, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
    ctx.strokeRect(mx, my, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
  }
  const b = selBounds();
  if (b) {
    const dx = dragSel ? dragSel.dx : 0, dy = dragSel ? dragSel.dy : 0, pad = 6 / view.s;
    ctx.fillStyle = 'rgba(59,109,255,0.07)';
    ctx.fillRect(b.x0 + dx - pad, b.y0 + dy - pad, b.x1 - b.x0 + pad * 2, b.y1 - b.y0 + pad * 2);
    ctx.strokeRect(b.x0 + dx - pad, b.y0 + dy - pad, b.x1 - b.x0 + pad * 2, b.y1 - b.y0 + pad * 2);
  }
  ctx.restore();
}

function updateSelBar() {
  const bar = document.getElementById('selBar');
  const b = selBounds();
  if (!b || dragSel || lasso || marquee) { bar.hidden = true; return; }
  bar.hidden = false;
  const x = Math.max(8, Math.min(window.innerWidth - 100, b.x0 * view.s + view.x));
  const y = Math.max(76, b.y0 * view.s + view.y - 50);
  bar.style.left = x + 'px';
  bar.style.top = y + 'px';
}

function redraw() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const fixed = isFixed(meta);
  ctx.fillStyle = fixed ? '#dfe2e8' : '#fff';
  ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
  ctx.setTransform(dpr * view.s, 0, 0, dpr * view.s, dpr * view.x, dpr * view.y);
  if (fixed) paintBackground(ctx, meta, bgBitmap);
  for (const s of strokes) {
    if (dragSel && selection && selection.has(s)) {
      ctx.save(); ctx.translate(dragSel.dx, dragSel.dy); drawStroke(s); ctx.restore();
    } else drawStroke(s);
  }
  if (current) drawStroke(current);
  if (stampPos) {
    ctx.save(); ctx.globalAlpha = 0.55; ctx.translate(stampPos[0], stampPos[1]);
    for (const st of stampStrokes(state.stamp)) drawStroke(st);
    ctx.restore();
  }
  drawSelectionUI();
  updateSelBar();
}

// ---------- 輸入（Pointer Events） ----------
function isEraser() { return state.tool === 'eraser'; }

function accepts(e) {
  return state.anyInput || e.pointerType === 'pen';
}

// 兩指手勢（手指不用來畫圖時）：縮放 + 平移。單指不動作，避免手掌誤觸。
const touches = new Map();
let pinchPrev = null;
const isTouchGesture = (e) => e.pointerType === 'touch' && !state.anyInput;
function pinchState() {
  if (touches.size < 2) return null;
  const [a, b] = [...touches.values()];
  return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
}

canvas.addEventListener('pointerdown', (e) => {
  if (isTouchGesture(e)) {
    if (activePointerId !== null) return;
    e.preventDefault();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture(e.pointerId);
    pinchPrev = pinchState();
    return;
  }
  if (!accepts(e) || activePointerId !== null) return;
  e.preventDefault();
  touches.clear(); pinchPrev = null;
  activePointerId = e.pointerId;
  canvas.setPointerCapture(e.pointerId);
  const w = toWorld(e.clientX, e.clientY);

  if (state.tool === 'pen') {
    current = { tool: 'pen', color: state.color, width: state.width, points: [[w[0], w[1], e.pressure]] };
  } else if (state.tool === 'lasso') {
    startLasso(w);
  } else if (state.tool === 'stamp') {
    selection = null;
    stampPos = w;
  } else if (state.tool === 'select') {
    startSelect(w);
  } else {
    erased = strokes.slice(); // 擦除前的快照，供復原用
    lastEraser = null;
    eraseAt(w[0], w[1]);
  }
  redraw();
});

canvas.addEventListener('pointermove', (e) => {
  if (touches.has(e.pointerId)) {
    e.preventDefault();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const cur = pinchState();
    if (cur && pinchPrev) {
      const ratio = pinchPrev.d > 0 ? cur.d / pinchPrev.d : 1;
      const ns = clampZoom(view.s * ratio);
      const wx = (pinchPrev.cx - view.x) / view.s, wy = (pinchPrev.cy - view.y) / view.s;
      view.s = ns;
      view.x = cur.cx - wx * ns;
      view.y = cur.cy - wy * ns;
      updateZoomUI();
      redraw();
    }
    pinchPrev = cur;
    return;
  }
  if (e.pointerId !== activePointerId) return;
  e.preventDefault();
  // 合併事件讓高頻率的 Pencil 筆跡更滑順
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of (events.length ? events : [e])) {
    const w = toWorld(ev.clientX, ev.clientY);
    if (state.tool === 'pen' && current) {
      const last = current.points[current.points.length - 1];
      if (Math.hypot(w[0] - last[0], w[1] - last[1]) >= 0.5 / view.s) current.points.push([w[0], w[1], ev.pressure]);
    } else if (state.tool === 'lasso') {
      lassoMove(w);
    } else if (state.tool === 'stamp') {
      stampPos = w;
    } else if (state.tool === 'select') {
      selectMove(w);
    } else if (isEraser()) {
      eraseAt(w[0], w[1]);
    }
  }
  redraw();
});

function endStroke(e) {
  if (touches.delete(e.pointerId)) { pinchPrev = pinchState(); return; }
  if (e.pointerId !== activePointerId) return;
  activePointerId = null;
  if (state.tool === 'pen' && current) {
    strokes.push(current);
    pushUndo({ type: 'add', stroke: current });
    current = null;
  } else if (state.tool === 'lasso') {
    endLasso();
  } else if (state.tool === 'stamp') {
    if (stampPos && e.type !== 'pointercancel') placeStamp(stampPos[0], stampPos[1]);
    stampPos = null;
  } else if (state.tool === 'select') {
    if (e.type === 'pointercancel') { dragSel = null; marquee = null; } else selectEnd();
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

// 滑鼠滾輪平移；Ctrl/⌘ + 滾輪（或觸控板雙指捏合）縮放
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
  else { view.x -= e.deltaX; view.y -= e.deltaY; redraw(); }
}, { passive: false });

// 防止 iPad 長按選取、右鍵選單
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- M4：套索選取、移動 ----------
function startLasso(w) {
  const b = selBounds();
  const pad = 6 / view.s;
  if (b && w[0] >= b.x0 - pad && w[0] <= b.x1 + pad && w[1] >= b.y0 - pad && w[1] <= b.y1 + pad) {
    dragSel = { sx: w[0], sy: w[1], dx: 0, dy: 0 }; // 在選取範圍內按下 = 拖曳移動
    return;
  }
  selection = null;
  lasso = [w];
}
function lassoMove(w) {
  if (dragSel) { dragSel.dx = w[0] - dragSel.sx; dragSel.dy = w[1] - dragSel.sy; }
  else if (lasso) lasso.push(w);
}
function endLasso() {
  if (dragSel) {
    const { dx, dy } = dragSel;
    dragSel = null;
    if (Math.hypot(dx, dy) * view.s > 2) moveSelection(dx, dy);
  } else if (lasso) {
    const poly = lasso;
    lasso = null;
    if (poly.length >= 3) {
      const sel = new Set(strokes.filter((st) => insideRatio(st, poly) >= 0.5));
      selection = sel.size ? sel : null;
    }
  }
}
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function insideRatio(st, poly) {
  const step = Math.max(1, Math.floor(st.points.length / 60));
  let n = 0, hit = 0;
  for (let i = 0; i < st.points.length; i += step) {
    n++;
    if (pointInPoly(st.points[i][0], st.points[i][1], poly)) hit++;
  }
  return n ? hit / n : 0;
}
function moveSelection(dx, dy) {
  const before = strokes.slice();
  const newSel = new Set();
  strokes = strokes.map((st) => {
    if (!selection.has(st)) return st;
    const n = { ...st, points: st.points.map((p) => [p[0] + dx, p[1] + dy, p[2]]) };
    newSel.add(n);
    return n;
  });
  selection = newSel;
  pushUndo({ type: 'replace', before, after: strokes.slice() });
}
function deleteSelection() {
  if (!selection || !selection.size) return;
  const before = strokes.slice();
  strokes = strokes.filter((st) => !selection.has(st));
  selection = null;
  pushUndo({ type: 'replace', before, after: strokes.slice() });
  redraw();
}

// ---------- 選取工具：點一下選物件（印章整組一起選），按住拖曳移動 ----------
function hitStroke(w) {
  const tol = 14 / view.s;
  for (let i = strokes.length - 1; i >= 0; i--) {
    const st = strokes[i], r = tol + st.width / 2, pts = st.points;
    if (pts.length === 1) { if (Math.hypot(w[0] - pts[0][0], w[1] - pts[0][1]) <= r) return st; continue; }
    for (let j = 1; j < pts.length; j++) if (distToSegment(w[0], w[1], pts[j - 1], pts[j]) <= r) return st;
  }
  return null;
}
function startSelect(w) {
  const hit = hitStroke(w);
  if (hit) {
    if (!selection || !selection.has(hit)) selection = new Set(hit.group ? strokes.filter((s) => s.group === hit.group) : [hit]);
    dragSel = { sx: w[0], sy: w[1], dx: 0, dy: 0 };
    return;
  }
  const b = selBounds(), pad = 6 / view.s;
  if (b && w[0] >= b.x0 - pad && w[0] <= b.x1 + pad && w[1] >= b.y0 - pad && w[1] <= b.y1 + pad) {
    dragSel = { sx: w[0], sy: w[1], dx: 0, dy: 0 };
  } else { selection = null; marquee = { x0: w[0], y0: w[1], x1: w[0], y1: w[1] }; } // 空白處按下 = 拉框選取
}
function selectMove(w) {
  if (marquee) { marquee.x1 = w[0]; marquee.y1 = w[1]; } else lassoMove(w);
}
function selectEnd() {
  if (!marquee) { endLasso(); return; }
  const r = { x0: Math.min(marquee.x0, marquee.x1), x1: Math.max(marquee.x0, marquee.x1), y0: Math.min(marquee.y0, marquee.y1), y1: Math.max(marquee.y0, marquee.y1) };
  marquee = null;
  if ((r.x1 - r.x0) * view.s < 4 && (r.y1 - r.y0) * view.s < 4) return; // 只是點一下
  const hit = (p) => p[0] >= r.x0 && p[0] <= r.x1 && p[1] >= r.y0 && p[1] <= r.y1;
  const groups = new Set();
  const picked = strokes.filter((st) => {
    const ok = st.points.length === 1 ? hit(st.points[0]) : densify(st.points, 6).some(hit);
    if (ok && st.group) groups.add(st.group);
    return ok;
  });
  const sel = new Set(picked);
  for (const st of strokes) if (st.group && groups.has(st.group)) sel.add(st); // 框到印章的任何一條線，整個印章一起選
  selection = sel.size ? sel : null;
}

// ---------- 印章：和弦圖、六線譜（蓋在任何頁面上，本身就是一組筆跡） ----------
// 印章 = 一組灰色細線筆跡，蓋下去後和手寫的字一樣可以用套索移動、刪除、擦除、復原。
const STAMP_COLOR = '#8a8f98';
function stampStrokes(kind) {
  const out = [];
  const line = (pts, width = 1.2) => out.push({ tool: 'pen', color: STAMP_COLOR, width, points: pts.map(([x, y]) => [x, y, 0.5]) });
  if (kind === 'tab') {
    const gap = 14, W = 800, x0 = -W / 2, x1 = W / 2, y0 = -gap * 2.5, lineX = x0 + 36; // 左邊 36px 留給大大的 TAB
    for (let i = 0; i < 6; i++) line([[lineX, y0 + i * gap], [x1, y0 + i * gap]]);
    line([[lineX, y0], [lineX, y0 + gap * 5]]);
    line([[x1, y0], [x1, y0 + gap * 5]]);
    // T A B：三個字上下排開、各佔約 1.5 格高，用線段畫才能跟著印章一起移動
    const cx = x0 + 16, w = 6.5, h = 8;
    const letter = (cy, paths) => paths.forEach((pa) => line(pa.map(([a, b]) => [cx + a * w, cy + b * h]), 2));
    letter(y0 + 14, [[[-1, -1], [1, -1]], [[0, -1], [0, 1]]]);                                                    // T
    letter(y0 + 35, [[[-1, 1], [0, -1]], [[0, -1], [1, 1]], [[-0.55, 0.3], [0.55, 0.3]]]);                       // A
    letter(y0 + 56, [[[-0.8, -1], [-0.8, 1]],
      [[-0.8, -1], [0.3, -1], [0.75, -0.75], [0.75, -0.25], [0.3, 0], [-0.8, 0]],
      [[-0.8, 0], [0.45, 0], [0.95, 0.3], [0.95, 0.7], [0.45, 1], [-0.8, 1]]]);                                  // B
  } else {
    const sGap = 22, fGap = 28, strings = 6, frets = 5;
    const gw = sGap * (strings - 1), gh = fGap * frets;
    const x0 = -gw / 2, y0 = -gh / 2 + 22;           // 格子往下挪，上面留給和弦名稱
    line([[x0 - 8, y0 - 34], [x0 + gw + 8, y0 - 34]]); // 和弦名稱底線
    for (let i = 0; i < strings; i++) line([[x0 + i * sGap, y0], [x0 + i * sGap, y0 + gh]]);
    for (let j = 1; j <= frets; j++) line([[x0, y0 + j * fGap], [x0 + gw, y0 + j * fGap]]);
    line([[x0 - 1, y0], [x0 + gw + 1, y0]], 4);        // 琴枕
  }
  return out;
}

function placeStamp(x, y) {
  const before = strokes.slice();
  const group = uid(); // 同一個印章的線共用 group，選取工具點一下就選整個印章
  const added = stampStrokes(state.stamp).map((st) => ({ ...st, group, points: st.points.map((p) => [p[0] + x, p[1] + y, p[2]]) }));
  strokes = strokes.concat(added);
  pushUndo({ type: 'replace', before, after: strokes.slice() });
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
  const rr = state.eraserSize / view.s + s.width / 2; // 橡皮擦大小以螢幕像素為準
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
  selection = null;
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
  selection = null;
  updateButtons();
  redraw();
  scheduleSave();
}

function clearAll() {
  if (!strokes.length) return;
  if (!confirm('清除整頁？（可以按「復原」救回）')) return;
  pushUndo({ type: 'clear', strokes: strokes.slice() });
  strokes = [];
  selection = null;
  redraw();
}

// ---------- 工具列 ----------
const $ = (id) => document.getElementById(id);

function setTool(t, mode) {
  state.tool = t;
  if (mode) state.eraserMode = mode;
  const er = t === 'eraser';
  $('pen').classList.toggle('active', t === 'pen');
  $('lasso').classList.toggle('active', t === 'lasso');
  $('eraser').classList.toggle('active', er && state.eraserMode === 'part');
  $('strokeEraser').classList.toggle('active', er && state.eraserMode === 'stroke');
  $('stamp').classList.toggle('active', t === 'stamp');
  $('select').classList.toggle('active', t === 'select');
  $('stampPick').hidden = t !== 'stamp';
  $('penSize').hidden = er || t === 'lasso' || t === 'stamp' || t === 'select';
  $('eraserSize').hidden = !er;
  canvas.style.cursor = er ? 'none' : 'crosshair';
  if (!er) ring.style.display = 'none';
  if (t !== 'stamp') stampPos = null;
  if (t !== 'lasso' && t !== 'select' && (selection || lasso || dragSel)) { selection = null; lasso = null; dragSel = null; marquee = null; redraw(); }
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
$('lasso').addEventListener('click', () => setTool('lasso'));
$('stamp').addEventListener('click', () => setTool('stamp'));
$('select').addEventListener('click', () => setTool('select'));
$('stampSelect').addEventListener('change', (e) => { state.stamp = e.target.value; });
$('selDelete').addEventListener('click', deleteSelection);
$('zoomReset').addEventListener('click', () => { fitView(); redraw(); });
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
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection) {
    e.preventDefault();
    deleteSelection();
  }
});

// 阻擋 iOS 手勢縮放與頁面捲動
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(ev, (e) => e.preventDefault());
}
document.addEventListener('touchmove', (e) => {
  if (!e.target.closest('#toolbar, #sidebar, #selBar')) e.preventDefault();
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
      const req = indexedDB.open(DB_NAME, 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('notebooks')) db.createObjectStore('notebooks', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' }); // M4：PDF 原始檔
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
const dbKeys = (store) => idb(store, 'readonly', (s) => s.getAllKeys());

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
    await dbPut('pages', { id, notebookId: nb.id, background: meta.background, w: meta.w, h: meta.h, pdf: meta.pdf, strokes });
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

async function newPageRecord(notebookId, bg = 'blank') {
  const p = { id: uid(), notebookId, background: bg, strokes: [] };
  if (bg !== 'blank') { p.w = PAGE_W; p.h = PAGE_H; } // 模板頁有固定紙張大小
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
  selection = null; lasso = null; dragSel = null; stampPos = null; marquee = null;
  meta = metaOf(p);
  bgBitmap = null;
  fitView();
  if (meta.background === 'pdf') {
    const wanted = p.id;
    getPdfBitmap(meta)
      .then((b) => { if (pageId === wanted) { bgBitmap = b; redraw(); } })
      .catch((err) => { setStatus('PDF 載入失敗（第一次需要網路）', true); console.error(err); });
  }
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
  const p = await newPageRecord(nb.id, $('bgSelect').value);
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
  gcFiles();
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
  await gcFiles();
  notebooks = notebooks.filter((n) => n !== gone);
  if (!notebooks.length) await newNotebook('我的筆記本');
  pageId = null;
  await openNotebook(notebooks[0]);
}

// ---------- M4：背景模板（六線譜、和弦圖） ----------
const PAGE_W = 1000, PAGE_H = 1414; // 模板頁的紙張大小（約 A4 比例，頁面座標）

function metaOf(p) { return { background: p.background || 'blank', w: p.w, h: p.h, pdf: p.pdf }; }

function paintBackground(c, m, bmp) {
  c.fillStyle = '#fff';
  c.fillRect(0, 0, m.w, m.h);
  if (m.background === 'pdf') { if (bmp) c.drawImage(bmp, 0, 0, m.w, m.h); }
  else if (m.background === 'staff') drawStaffPage(c, m);
  else if (m.background === 'chords') drawChordsPage(c, m);
}

function drawStaffPage(c, m) {
  const gap = 12, left = 60, right = m.w - 60, pitch = 135;
  c.save();
  c.strokeStyle = '#8a8f98';
  c.fillStyle = '#8a8f98';
  c.lineWidth = 1;
  c.font = 'bold 20px sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  for (let y = 100; y + gap * 5 <= m.h - 60; y += pitch) {
    c.beginPath();
    for (let i = 0; i < 6; i++) { c.moveTo(left, y + i * gap); c.lineTo(right, y + i * gap); }
    c.moveTo(left, y); c.lineTo(left, y + gap * 5);
    c.moveTo(right, y); c.lineTo(right, y + gap * 5);
    c.stroke();
    // 左邊的 T A B
    c.save();
    c.fillStyle = '#fff';
    c.fillRect(left + 4, y + 2, 26, gap * 5 - 4);
    c.restore();
    c.font = 'bold 15px sans-serif';
    c.fillText('T', left + 17, y + gap * 1.5);
    c.fillText('A', left + 17, y + gap * 2.5);
    c.fillText('B', left + 17, y + gap * 3.5);
  }
  c.restore();
}

function drawChordsPage(c, m) {
  const cols = 4, cellW = (m.w - 120) / cols, cellH = 250, gx0 = 60, gy0 = 70;
  const sGap = 22, fGap = 28, strings = 6, frets = 5;
  c.save();
  c.strokeStyle = '#555';
  c.fillStyle = '#777';
  for (let r = 0; gy0 + (r + 1) * cellH <= m.h - 30; r++) {
    for (let k = 0; k < cols; k++) {
      const cx = gx0 + k * cellW, cy = gy0 + r * cellH;
      const x0 = cx + (cellW - sGap * (strings - 1)) / 2, y0 = cy + 78;
      // 和弦名稱底線
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x0 - 6, cy + 34); c.lineTo(x0 + sGap * (strings - 1) + 6, cy + 34); c.stroke();
      // 琴弦
      c.beginPath();
      for (let i = 0; i < strings; i++) { c.moveTo(x0 + i * sGap, y0); c.lineTo(x0 + i * sGap, y0 + fGap * frets); }
      // 琴格
      for (let j = 0; j <= frets; j++) { c.moveTo(x0, y0 + j * fGap); c.lineTo(x0 + sGap * (strings - 1), y0 + j * fGap); }
      c.stroke();
      // 琴枕（粗線）
      c.lineWidth = 4;
      c.beginPath(); c.moveTo(x0 - 1, y0); c.lineTo(x0 + sGap * (strings - 1) + 1, y0); c.stroke();
    }
  }
  c.restore();
}

// ---------- M4：PDF 樂譜（PDF.js，第一次使用需要網路） ----------
const PDFJS_BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/';
let pdfjsPromise = null;
const pdfDocs = new Map();   // fileId -> Promise<PDFDocumentProxy>
const bmpCache = new Map();  // 'fileId:num' -> Promise<canvas>（最近用過的 3 頁）

function loadPdfJs() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  if (!pdfjsPromise) {
    pdfjsPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = PDFJS_BASE + 'pdf.min.js';
      el.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_BASE + 'pdf.worker.min.js'; resolve(window.pdfjsLib); };
      el.onerror = () => { pdfjsPromise = null; reject(new Error('無法載入 PDF.js（需要網路）')); };
      document.head.appendChild(el);
    });
  }
  return pdfjsPromise;
}

function getPdfDoc(fileId) {
  if (!pdfDocs.has(fileId)) {
    const pr = (async () => {
      const lib = await loadPdfJs();
      const rec = await dbGet('files', fileId);
      if (!rec) throw new Error('找不到 PDF 檔案');
      return lib.getDocument({ data: new Uint8Array(rec.data.slice(0)) }).promise;
    })();
    pr.catch(() => pdfDocs.delete(fileId));
    pdfDocs.set(fileId, pr);
  }
  return pdfDocs.get(fileId);
}

async function renderPdfPage(m, pxWidth) {
  const doc = await getPdfDoc(m.pdf.fileId);
  const pg = await doc.getPage(m.pdf.num);
  const vp = pg.getViewport({ scale: pxWidth / pg.getViewport({ scale: 1 }).width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c;
}

function getPdfBitmap(m) {
  const key = m.pdf.fileId + ':' + m.pdf.num;
  if (bmpCache.has(key)) { const v = bmpCache.get(key); bmpCache.delete(key); bmpCache.set(key, v); return v; }
  const pr = renderPdfPage(m, 2400);
  pr.catch(() => bmpCache.delete(key));
  bmpCache.set(key, pr);
  while (bmpCache.size > 3) bmpCache.delete(bmpCache.keys().next().value);
  return pr;
}

async function importPdf(file) {
  setStatus('讀取 PDF…');
  const buf = await file.arrayBuffer();
  const lib = await loadPdfJs();
  const doc = await lib.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
  if (doc.numPages > 80 && !confirm(`這份 PDF 有 ${doc.numPages} 頁，會全部加進目前的筆記本。繼續？`)) { setStatus(''); return; }
  await saveNow();
  const fileId = uid();
  await dbPut('files', { id: fileId, name: file.name, data: buf });
  pdfDocs.set(fileId, Promise.resolve(doc));
  const ids = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
    const rec = { id: uid(), notebookId: nb.id, background: 'pdf', w: PAGE_W, h: Math.round(PAGE_W * vp.height / vp.width), pdf: { fileId, num: i }, strokes: [] };
    await dbPut('pages', rec);
    ids.push(rec.id);
  }
  nb.pageIds.splice(pageIndex() + 1, 0, ...ids);
  await dbPut('notebooks', nb);
  await loadPage(ids[0]);
  setStatus(`已匯入 ${ids.length} 頁 ✓`);
}

// 刪頁或刪筆記本後，清掉沒有任何頁面用到的 PDF 原始檔
async function gcFiles() {
  const used = new Set((await dbAll('pages')).filter((p) => p.pdf).map((p) => p.pdf.fileId));
  for (const id of await dbKeys('files')) {
    if (!used.has(id)) { await dbDel('files', id); pdfDocs.delete(id); }
  }
}

$('importPdf').addEventListener('click', () => $('pdfFile').click());
$('pdfFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importPdf(f).catch((err) => { setStatus('PDF 匯入失敗！', true); alert('PDF 匯入失敗：' + err.message); console.error(err); });
});

// ---------- 縮圖列表 ----------
const THUMB_W = 140;

const makeThumb = (id) => renderPage(id, { outW: THUMB_W * 2 });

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
// v3：同 v2，另加 files（PDF 原始檔）。
// v2：{ app, version: 2, notebooks: [...], pages: [...] }（全部筆記本）
// v1：{ app, version: 1, pages: [{ strokes }] }（舊的單頁備份，取代目前這一頁）
function bufToB64(buf) {
  const u = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToBuf(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}

async function exportBackup() {
  await saveNow();
  const data = {
    app: 'guitar-notes',
    version: 3, // v3 多了 files（PDF 樂譜原始檔，base64）與頁面的 w/h/pdf
    files: (await dbAll('files')).map((f) => ({ id: f.id, name: f.name, data: bufToB64(f.data) })),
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

// 取得頁面內容（目前這頁用記憶體裡的，其他頁從資料庫讀）
async function pageData(id) {
  if (id === pageId) return { m: meta, sts: strokes };
  const p = (await dbGet('pages', id)) || {};
  return { m: metaOf(p), sts: p.strokes || [] };
}

// 頁面範圍：模板/PDF 頁是紙張大小；空白頁是「視窗大小 ∪ 所有筆跡」
function pageRect(m, sts) {
  if (isFixed(m)) return { x: 0, y: 0, w: m.w, h: m.h };
  let x0 = 0, y0 = 0, x1 = window.innerWidth, y1 = window.innerHeight;
  for (const s of sts) for (const p of s.points) {
    x0 = Math.min(x0, p[0] - 20); y0 = Math.min(y0, p[1] - 20);
    x1 = Math.max(x1, p[0] + 20); y1 = Math.max(y1, p[1] + 20);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// 把一頁畫成白底圖片。k = 每個頁面單位幾個像素；outW 指定輸出寬度（縮圖用）
async function renderPage(id, { k = 2, outW = 0, strict = false } = {}) {
  const { m, sts } = await pageData(id);
  const r = pageRect(m, sts);
  if (outW) k = outW / r.w;
  const c = document.createElement('canvas');
  c.width = Math.round(r.w * k);
  c.height = Math.round(r.h * k);
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, c.width, c.height);
  x.scale(c.width / r.w, c.height / r.h);
  x.translate(-r.x, -r.y);
  let bmp = null;
  if (m.background === 'pdf') {
    try { bmp = (id === pageId && bgBitmap) || await renderPdfPage(m, Math.min(2400, c.width)); }
    catch (err) { if (strict) throw err; console.warn('PDF 背景無法繪製', err); }
  }
  if (isFixed(m)) paintBackground(x, m, bmp);
  for (const s of sts) drawStroke(s, x);
  return c;
}

async function exportPng() {
  await saveNow();
  const c = await renderPage(pageId, { strict: true });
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
  const pw = 595.28;
  const imgs = [];
  for (const id of ids) {
    const c = await renderPage(id, { strict: true });
    imgs.push({ data: new Uint8Array(await (await toBlob(c, 'image/jpeg', 0.92)).arrayBuffer()), w: c.width, h: c.height, ph: +(pw * c.height / c.width).toFixed(2) });
  }

  // 物件編號：1 目錄、2 頁面樹；第 i 頁用 3+3i（頁面）、4+3i（內容）、5+3i（圖片）
  push('%PDF-1.4\n');
  obj(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => push(`<< /Type /Pages /Count ${ids.length} /Kids [${ids.map((_, i) => `${3 + 3 * i} 0 R`).join(' ')}] >>`));
  imgs.forEach((im, i) => {
    const p = 3 + 3 * i;
    obj(p, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${im.ph}] /Resources << /XObject << /Im0 ${p + 2} 0 R >> >> /Contents ${p + 1} 0 R >>`));
    const content = `q ${pw} 0 0 ${im.ph} 0 0 cm /Im0 Do Q`;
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
      const fileMap = new Map(); // 備份裡的 PDF 檔 id -> 匯入後的新 id
      const importFile = async (oldId) => {
        if (fileMap.has(oldId)) return fileMap.get(oldId);
        const f = (data.files || []).find((x) => x.id === oldId);
        if (!f) return null;
        const id = uid();
        await dbPut('files', { id, name: f.name, data: b64ToBuf(f.data) });
        fileMap.set(oldId, id);
        return id;
      };
      for (const src of data.notebooks) {
        const n = { id: uid(), name: src.name + '（匯入）', createdAt: Date.now(), pageIds: [], lastPageId: null };
        for (const pid of src.pageIds || []) {
          const sp = pageMap.get(pid);
          if (!sp) continue;
          const p = { id: uid(), notebookId: n.id, background: sp.background || 'blank', strokes: fixPoints(sp.strokes) };
          if (sp.background && sp.background !== 'blank' && sp.w > 0 && sp.h > 0) { p.w = sp.w; p.h = sp.h; }
          if (sp.background === 'pdf') {
            const fid = sp.pdf && await importFile(sp.pdf.fileId);
            if (fid) p.pdf = { fileId: fid, num: sp.pdf.num };
            else if (p.w) p.background = 'blank', delete p.w, delete p.h; // 備份裡沒有 PDF 檔，退成空白頁
          }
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
