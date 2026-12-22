const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFNumber, PDFHexString, StandardFonts, ParseSpeeds, degrees, rgb,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } = PDFLib;
const pdfjs = globalThis.pdfjsLib;
pdfjs.GlobalWorkerOptions.workerPort = new Worker(
  URL.createObjectURL(new Blob([document.getElementById('worker').textContent], { type: 'text/javascript' })));

const $ = id => document.getElementById(id);
const N = PDFName.of;

/* ---------- State ----------
   sources: Map id -> {id,name,label,kind:'pdf'|'image',type,bytes,password,color,pages:[{w,h}],doc|bitmap}
   items:   array of immutable objects, one per page on the mat, in output order:
            {id,kind:'page',src,page,rot,crop,head,mark} | {id,kind:'text',title,sub,...} | {id,kind:'blank',rot} */
const sources = new Map();
let items = [], selected = new Set(), anchor = null, uid = 1, dirty = false;
let past = [], future = [];
const COLORS = ['#e4572e', '#3b8ea5', '#f0a202', '#9a5fb0', '#6aa84f', '#d1477a', '#4a6fd1', '#8c6d46'];
const PAPER = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008], a3: [841.89, 1190.55], a5: [419.53, 595.28] };
const DEFAULTS = { name: 'Combined', title: '', author: '', paper: 'orig', nup: '1', orient: 'auto', margin: 10, num: false, numFmt: 'n', numPos: 'bc',
  numStart: 1, numSkip: 0, head: '', headPos: 'tl', foot: '', footPos: 'bl', fsize: 10, marks: true, img: 'full' };
let S = { ...DEFAULTS };
try { S = { ...S, ...JSON.parse(localStorage.getItem('pdf-combiner') || '{}'), name: 'Combined', title: '' }; } catch {}

/* ---------- Geometry ---------- */
const mod360 = d => ((d % 360) + 360) % 360;
// Rect as fractions from the top-left corner, turned clockwise together with its page.
function turnRect(r, deg) {
  for (let i = mod360(deg) / 90; i > 0; i--) r = { x0: 1 - r.y1, y0: r.x0, x1: 1 - r.y0, y1: r.x1 };
  return r;
}
const FULL = { x0: 0, y0: 0, x1: 1, y1: 1 };
// Visible size in points, after crop and rotation.
function sizeOf(i, list = items) {
  const it = list[i];
  let w, h;
  if (it.kind === 'page') {
    const p = sources.get(it.src).pages[it.page], c = it.crop || FULL;
    w = p.w * (c.x1 - c.x0); h = p.h * (c.y1 - c.y0);
  } else {
    if (S.paper !== 'orig') [w, h] = PAPER[S.paper];
    else {
      let j = list.findIndex((x, k) => k > i && x.kind === 'page');
      if (j < 0) j = list.findLastIndex(x => x.kind === 'page');
      return j < 0 ? PAPER.a4 : sizeOf(j, list);
    }
    if (S.orient === 'l') [w, h] = [h, w];
  }
  return mod360(it.rot || 0) % 180 ? [h, w] : [w, h];
}

/* ---------- History ---------- */
const snap = () => ({ items, src: [...sources.values()] });
function restore(s) { items = s.items; sources.clear(); s.src.forEach(x => sources.set(x.id, x)); }
function commit(next, sel) {
  past.push(snap()); if (past.length > 200) past.shift();
  future = []; items = next; dirty = true;
  if (sel) selected = new Set(sel);
  render();
}
function step(from, to) {
  if (!from.length) return;
  to.push(snap()); restore(from.pop()); dirty = true; render();
}
const patch = (ids, fn) => commit(items.map(it => ids.has(it.id) ? { ...it, ...fn(it) } : it));
const newItem = o => ({ id: uid++, ...o });
const pageItem = (src, page) => newItem({ kind: 'page', src, page, rot: 0, crop: null, head: '', mark: '' });

/* ---------- Messages ---------- */
let statusTimer;
function say(msg, bad) {
  $('status').textContent = msg; $('status').classList.toggle('bad', !!bad);
  clearTimeout(statusTimer); statusTimer = setTimeout(summary, bad ? 15000 : 5000);
}
function summary() {
  $('status').classList.remove('bad');
  const n = items.length, o = n ? sheets(items).length : 0;
  $('status').textContent = !n ? '' : `${n} page${n > 1 ? 's' : ''}` + (o !== n ? ` on ${o} sheet${o > 1 ? 's' : ''}` : '') + ` from ${sources.size} file${sources.size === 1 ? '' : 's'}`;
}
async function busy(msg) { $('busy').hidden = !msg; $('busyMsg').textContent = msg || ''; await new Promise(r => setTimeout(r)); }
function ask(dlg) { return new Promise(res => { dlg.returnValue = ''; dlg.addEventListener('close', () => res(dlg.returnValue === 'ok'), { once: true }); dlg.showModal(); }); }

/* ---------- Opening files ---------- */
async function askPassword(name, wrong) {
  $('pMsg').textContent = (wrong ? 'That password did not work. ' : '') + `Enter the password for ${name}.`;
  $('pIn').value = '';
  const hidden = $('busy').hidden; $('busy').hidden = true;
  const ok = await ask($('dPass')); $('busy').hidden = hidden;
  return ok ? $('pIn').value : null;
}
async function openSource(name, type, bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  const src = { id: 's' + uid++, name, label: name.replace(/\.[^.]+$/, ''), bytes, type, password: '', color: COLORS[sources.size % COLORS.length], pages: [] };
  if (head.includes('%PDF-')) {
    src.kind = 'pdf';
    // pdf.js takes ownership of the buffer, so it gets its own copy.
    const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false, verbosity: 0 });
    let skipped = false;
    task.onPassword = async (update, reason) => {
      const p = await askPassword(name, reason === 2);
      if (p === null) { skipped = true; task.destroy(); return; }
      src.password = p; update(p);
    };
    try { src.doc = await task.promise; } catch (e) { throw new Error(skipped ? 'skipped, no password given' : 'this PDF is damaged or not readable'); }
    for (let i = 1; i <= src.doc.numPages; i++) {
      const v = (await src.doc.getPage(i)).getViewport({ scale: 1 });
      src.pages.push({ w: v.width, h: v.height });
      if (i % 100 === 0) await busy(`Reading ${name}, page ${i} of ${src.doc.numPages}`);
    }
  } else {
    src.kind = 'image';
    src.type = head.startsWith('\xff\xd8') ? 'image/jpeg' : head.startsWith('\x89PNG') ? 'image/png' : type;
    try { src.bitmap = await createImageBitmap(new Blob([bytes], { type: src.type })); }
    catch { throw new Error(/hei[cf]$/i.test(name) ? 'HEIC photos are not supported, save it as JPG first' : /tiff?$/i.test(name) ? 'TIFF is not supported, save it as PNG or PDF first' : 'not a PDF or an image this browser can read'); }
    // 96 pixels per inch, but never larger than an A4 page.
    const { width: w, height: h } = src.bitmap, k = Math.min(0.75, 841.89 / Math.max(w, h));
    src.pages.push({ w: w * k, h: h * k });
  }
  return src;
}
async function addFiles(files, at = items.length) {
  files = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!files.length) return;
  const project = files.find(f => f.name.endsWith('.pdfcombine'));
  if (project) return loadProject(project);
  const before = snap(), added = [], errors = [];
  for (const f of files) {
    await busy(`Reading ${f.name}`);
    try {
      const s = await openSource(f.name, f.type, new Uint8Array(await f.arrayBuffer()));
      sources.set(s.id, s);
      s.pages.forEach((_, i) => added.push(pageItem(s.id, i)));
    } catch (e) { errors.push(`${f.name}: ${e.message}`); }
  }
  await busy();
  if (added.length) {
    if (!items.length && S.name === 'Combined' && files.length === 1) { S.name = files[0].name.replace(/\.[^.]+$/, '') + ' edited'; showSettings(); }
    past.push(before); future = []; dirty = true;
    items = [...items.slice(0, at), ...added, ...items.slice(at)];
    render();
  }
  if (errors.length) say('Could not add ' + errors.join('; '), true);
}

/* ---------- Page ranges, e.g. "1-3, 8, 12-" ---------- */
function parseRange(text, total) {
  const out = [];
  for (const part of text.toLowerCase().replace(/[\u2013\u2014]/g, '-').replace(/\s*-\s*/g, '-').split(/[,;\s]+/).filter(Boolean)) {
    if (part === 'all') { for (let i = 1; i <= total; i++) out.push(i); continue; }
    if (part === 'odd' || part === 'even') { for (let i = part === 'odd' ? 1 : 2; i <= total; i += 2) out.push(i); continue; }
    const m = part.match(/^(\d+)?\s*(-)?\s*(\d+)?$/);
    if (!m || (!m[1] && !m[3])) throw new Error(`"${part}" is not a page or range`);
    const a = +(m[1] ?? 1), b = m[2] ? +(m[3] ?? total) : a;
    if (a < 1 || b < 1 || a > total || b > total) throw new Error(`This file has pages 1 to ${total}`);
    for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) out.push(i);
  }
  return out;
}
function formatRange(nums) {
  const out = [];
  for (let i = 0; i < nums.length;) {
    let j = i; while (nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}-${nums[j]}` : nums[i]); i = j + 1;
  }
  return out.join(', ');
}
function applyRange(src, text) {
  let want;
  try { want = parseRange(text, src.pages.length); } catch (e) { say(e.message, true); return false; }
  // Pages already on the mat keep their rotation, crop and titles.
  const pool = items.filter(it => it.src === src.id);
  const next = want.map(n => { const k = pool.findIndex(it => it.page === n - 1); return k < 0 ? pageItem(src.id, n - 1) : pool.splice(k, 1)[0]; });
  const first = items.findIndex(it => it.src === src.id);
  const at = first < 0 ? items.length : first;
  commit([...items.slice(0, at), ...next, ...items.slice(at).filter(it => it.src !== src.id)]);
  return true;
}

/* ---------- Thumbnails ---------- */
const cache = new Map(); // most recently used page images
let queue = Promise.resolve();
// Draws the untouched source page (no crop or added rotation), long side = px.
async function renderBase(src, page, px) {
  if (src.kind === 'image') return src.bitmap;
  const p = await src.doc.getPage(page + 1), v1 = p.getViewport({ scale: 1 });
  const viewport = p.getViewport({ scale: px / Math.max(v1.width, v1.height) });
  const c = document.createElement('canvas'); c.width = Math.max(1, viewport.width); c.height = Math.max(1, viewport.height);
  await p.render({ canvasContext: c.getContext('2d'), viewport }).promise;
  return c;
}
function base(src, page) {
  const key = src.id + ':' + page;
  let p = cache.get(key);
  if (p) cache.delete(key);
  else { p = queue.then(() => renderBase(src, page, 640)); queue = p.catch(() => {}); }
  cache.set(key, p);
  if (cache.size > 80) cache.delete(cache.keys().next().value);
  return p;
}
function paint(cv, img, crop, rot, w, h) {
  const c = crop || FULL, g = cv.getContext('2d');
  cv.width = Math.max(1, Math.round(w)); cv.height = Math.max(1, Math.round(h));
  g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); g.imageSmoothingQuality = 'high';
  g.translate(cv.width / 2, cv.height / 2); g.rotate(rot * Math.PI / 180);
  const [dw, dh] = rot % 180 ? [cv.height, cv.width] : [cv.width, cv.height];
  g.drawImage(img, c.x0 * img.width, c.y0 * img.height, (c.x1 - c.x0) * img.width, (c.y1 - c.y0) * img.height, -dw / 2, -dh / 2, dw, dh);
}
const cssFont = (size, bold) => `${bold ? 'bold ' : ''}${size}px Helvetica, Arial, sans-serif`;
const mctx = document.createElement('canvas').getContext('2d');
const measure = (t, size, bold) => { mctx.font = cssFont(size, bold); return mctx.measureText(t).width; };
// Positions every line of a title page; y is the baseline measured from the top.
function layoutTitle(it, w, h, width) {
  const m = Math.min(w, h) * 0.1, lines = [];
  const wrap = (text, size, bold) => {
    for (const para of (text || '').split('\n')) {
      let line = '';
      for (const word of para.split(' ')) {
        const t = line ? line + ' ' + word : word;
        if (line && width(t, size, bold) > w - 2 * m) { lines.push({ text: line, size, bold }); line = word; } else line = t;
      }
      lines.push({ text: line, size, bold });
    }
  };
  const small = Math.max(9, it.size * 0.45);
  if (it.title) wrap(it.title, it.size, true);
  if (it.sub) { if (it.title) lines.push({ text: '', size: small }); wrap(it.sub, small, false); }
  let y = it.pos === 't' ? m : (h - lines.reduce((s, l) => s + l.size * 1.3, 0)) / 2;
  for (const l of lines) { l.y = y + l.size; y += l.size * 1.3; l.x = it.align === 'l' ? m : (w - width(l.text, l.size, l.bold)) / 2; }
  return lines;
}
async function drawTile(el) {
  const it = el.item, i = items.indexOf(it); if (i < 0 || !el.visible) return;
  const [w, h] = sizeOf(i), z = +$('zoom').value, k = Math.min(z / w, z * 1.22 / h), dpr = devicePixelRatio || 1;
  const cv = el.querySelector('canvas'); cv.style.width = w * k + 'px'; cv.style.height = h * k + 'px';
  const sig = [w, h, k, dpr].join() + JSON.stringify(it); if (el.sig === sig) return; el.sig = sig;
  if (it.kind === 'page') {
    try {
      const img = await base(sources.get(it.src), it.page);
      if (el.sig === sig) paint(cv, img, it.crop, mod360(it.rot), w * k * dpr, h * k * dpr);
    } catch { cv.width = cv.height = 1; }
  } else {
    cv.width = w * k * dpr; cv.height = h * k * dpr;
    const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    if (it.kind === 'text') { g.scale(k * dpr, k * dpr); g.fillStyle = '#111'; for (const l of layoutTitle(it, w, h, measure)) { g.font = cssFont(l.size, l.bold); g.fillText(l.text, l.x, l.y); } }
  }
}
// Only pages near the visible area keep an image in memory.
const seen = new IntersectionObserver(es => { for (const e of es) {
  const el = e.target; el.visible = e.isIntersecting;
  if (el.visible) drawTile(el); else { el.sig = null; const c = el.querySelector('canvas'); c.width = c.height = 1; }
} }, { root: $('mat'), rootMargin: '500px' });

/* ---------- Screen ---------- */
const tiles = new Map();
const nameOf = it => it.kind === 'text' ? (it.title || 'Title page') : it.kind === 'blank' ? 'Blank page' : it.mark || it.head || (() => { const s = sources.get(it.src); return s.pages.length > 1 ? `p. ${it.page + 1}, ${s.label}` : s.label; })();
function makeTile() {
  const el = document.createElement('div');
  el.className = 'tile'; el.role = 'option'; el.draggable = true;
  el.innerHTML = '<div class="box"><canvas width="1" height="1"></canvas></div><div class="num"></div><div class="cap"><i></i><span></span></div>';
  return el;
}
function render() {
  const ids = new Set(items.map(i => i.id));
  selected = new Set([...selected].filter(i => ids.has(i)));
  for (const [id, el] of tiles) if (!ids.has(id)) { seen.unobserve(el); el.remove(); tiles.delete(id); }
  const focus = document.activeElement;
  let prev = null;
  items.forEach((it, i) => {
    let el = tiles.get(it.id);
    if (!el) { el = makeTile(); tiles.set(it.id, el); }
    el.item = it;
    const want = prev ? prev.nextSibling : $('grid').firstChild;
    if (want !== el) $('grid').insertBefore(el, want);
    prev = el;
    if (!el.watched) { seen.observe(el); el.watched = true; }
    el.querySelector('.num').textContent = i + 1;
    const cap = el.querySelector('.cap span'); cap.textContent = nameOf(it);
    el.title = it.kind === 'page' ? sources.get(it.src).name + ', page ' + (it.page + 1) : nameOf(it);
    el.querySelector('i').style.background = it.kind === 'page' ? sources.get(it.src).color : '#fff';
    el.setAttribute('aria-label', `Page ${i + 1}: ${nameOf(it)}`);
    drawTile(el);
  });
  if (focus?.classList.contains('tile') && focus.isConnected) focus.focus({ preventScroll: true });
  $('empty').hidden = items.length > 0;
  renderSel(); renderSources(); summary();
  $('undo').disabled = !past.length; $('redo').disabled = !future.length;
  for (const b of ['save', 'preview', 'saveProj']) $(b).disabled = !items.length;
}
function renderSel() {
  let tabbed = false;
  for (const it of items) {
    const el = tiles.get(it.id), on = selected.has(it.id);
    el.setAttribute('aria-selected', on);
    el.tabIndex = -1; if (it.id === anchor) { el.tabIndex = 0; tabbed = true; }
  }
  if (!tabbed && items.length) tiles.get(items[0].id).tabIndex = 0;
  const n = selected.size, sel = items.filter(i => selected.has(i.id));
  $('selCount').textContent = n ? `${n} selected` : 'Click pages to select';
  document.querySelector('[data-do=del]').textContent = n ? `Remove (${n})` : 'Remove';
  document.querySelectorAll('#bar [data-do]').forEach(b => b.disabled = !n);
  document.querySelector('[data-do=crop]').disabled = !sel.some(i => i.kind === 'page');
  $('moveTo').disabled = $('moveBtn').disabled = !n; $('moveTo').max = Math.max(1, items.length);
  $('selAll').disabled = !items.length || n === items.length; $('selNone').disabled = !n;
  $('save').textContent = 'Save PDF';
}
function renderSources() {
  $('noSrc').hidden = sources.size > 0;
  $('sources').replaceChildren(...[...sources.values()].map(s => {
    const d = document.createElement('div'); d.className = 'src';
    d.innerHTML = `<div class="src-head"><span class="swatch"></span><b></b><button>Remove</button></div>
      <label><span>Name used for its bookmark</span><input></label><label class="r"><span></span><input></label>`;
    d.querySelector('.swatch').style.background = s.color;
    const b = d.querySelector('b'); b.textContent = s.name; b.title = s.name;
    const [label, range] = d.querySelectorAll('input'), rm = d.querySelector('button');
    label.value = s.label;
    label.onchange = () => { past.push(snap()); future = []; sources.set(s.id, { ...s, label: label.value }); dirty = true; setTimeout(render); };
    rm.setAttribute('aria-label', 'Remove ' + s.name);
    rm.onclick = () => { past.push(snap()); future = []; dirty = true; items = items.filter(i => i.src !== s.id); sources.delete(s.id); render(); };
    if (s.pages.length === 1) d.querySelector('.r').hidden = items.some(i => i.src === s.id);
    d.querySelector('.r span').textContent = `Pages to use, out of ${s.pages.length}`;
    range.value = formatRange(items.filter(i => i.src === s.id).map(i => i.page + 1));
    range.placeholder = 'e.g. 1-3, 8, 12-'; range.title = 'Use commas and dashes. "odd", "even" and "all" also work.';
    range.onkeydown = e => { if (e.key === 'Enter') range.blur(); };
    range.onchange = () => setTimeout(() => { if (!applyRange(s, range.value)) range.focus(); });
    return d;
  }));
}

/* ---------- Settings ---------- */
function showSettings() {
  document.querySelectorAll('[data-s]').forEach(el => { const k = el.id.slice(2); if (el.type === 'checkbox') el.checked = S[k]; else el.value = S[k]; });
  $('fitOpts').hidden = $('fitHint').hidden = S.paper === 'orig';
  ['numFmt', 'numPos', 'numStart', 'numSkip'].forEach(k => $('s-' + k).disabled = !S.num);
}
document.querySelectorAll('[data-s]').forEach(el => el.addEventListener('input', () => {
  const k = el.id.slice(2);
  S[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Math.min(+el.max || 1e6, Math.max(+el.min, +el.value || 0)) : el.value;
  // Several pages on one sheet needs a real paper size.
  if (k === 'nup' && S.nup !== '1' && S.paper === 'orig') { S.paper = 'a4'; $('s-paper').value = 'a4'; }
  if (k === 'paper' && S.paper === 'orig') { S.nup = '1'; $('s-nup').value = '1'; }
  $('fitOpts').hidden = $('fitHint').hidden = S.paper === 'orig';
  ['numFmt', 'numPos', 'numStart', 'numSkip'].forEach(j => $('s-' + j).disabled = !S.num);
  try { localStorage.setItem('pdf-combiner', JSON.stringify(S)); } catch {}
  dirty = items.length > 0;
  if (['paper', 'orient', 'nup'].includes(k)) { tiles.forEach(drawTile); summary(); }
}));
document.querySelectorAll('[data-s][type=number]').forEach(el => el.addEventListener('change', () => el.value = S[el.id.slice(2)]));

/* ---------- Editing actions ---------- */
function moveTo(ids, at) { // at = index in the current list to insert before
  const mov = items.filter(i => ids.has(i.id)), rest = items.filter(i => !ids.has(i.id));
  const k = items.slice(0, at).filter(i => !ids.has(i.id)).length;
  commit([...rest.slice(0, k), ...mov, ...rest.slice(k)]);
}
const insertAt = () => { const k = items.findLastIndex(i => selected.has(i.id)); return k < 0 ? items.length : k + 1; };
function insert(it, at = insertAt()) { commit([...items.slice(0, at), it, ...items.slice(at)]); anchor = it.id; renderSel(); tiles.get(it.id).scrollIntoView({ block: 'nearest' }); }

async function editText(it) {
  const v = it || { title: '', sub: '', size: 36, align: 'c', pos: 'm' };
  $('tTitle').value = v.title; $('tSub').value = v.sub; $('tSize').value = v.size; $('tAlign').value = v.align; $('tPos').value = v.pos;
  if (!await ask($('dText'))) return;
  const o = { title: $('tTitle').value.trim(), sub: $('tSub').value.trim(), size: Math.min(120, Math.max(8, +$('tSize').value || 36)), align: $('tAlign').value, pos: $('tPos').value };
  if (it) patch(new Set([it.id]), () => o);
  else insert(newItem({ kind: 'text', rot: 0, ...o }), selected.size ? items.findIndex(i => selected.has(i.id)) : 0);
}
async function editTitles() {
  const sel = items.filter(i => selected.has(i.id));
  if (sel.length === 1 && sel[0].kind === 'text') return editText(sel[0]);
  const ids = new Set(sel.map(i => i.id)), same = k => sel.every(i => (i[k] || '') === (sel[0][k] || '')) ? sel[0][k] || '' : null;
  const h = same('head'), m = same('mark');
  $('hHead').value = h ?? ''; $('hMark').value = m ?? '';
  $('hHint').textContent = sel.length > 1 ? `The heading goes on all ${sel.length} pages. The bookmark points to the first one.` : 'Leave either one empty if you do not need it.';
  if (!await ask($('dTitle'))) return;
  const nh = $('hHead').value.trim(), nm = $('hMark').value.trim();
  patch(ids, it => ({ head: h === null && !nh ? it.head : nh, mark: m === null && !nm ? it.mark : it.id === sel[0].id ? nm : '' }));
}

/* Crop dialog: rectangle is kept in the orientation shown on screen. */
let cr = FULL;
function showCrop(skip) {
  const b = $('cropBox').style;
  b.left = cr.x0 * 100 + '%'; b.top = cr.y0 * 100 + '%'; b.width = (cr.x1 - cr.x0) * 100 + '%'; b.height = (cr.y1 - cr.y0) * 100 + '%';
  const f = x => Math.round(x * 1000) / 10;
  [['cL', cr.x0], ['cT', cr.y0], ['cR', 1 - cr.x1], ['cB', 1 - cr.y1]].forEach(([id, v]) => { if (id !== skip) $(id).value = f(v); });
}
for (const [x, y] of [[0, 0], [.5, 0], [1, 0], [0, .5], [1, .5], [0, 1], [.5, 1], [1, 1]]) {
  const i = document.createElement('i'); i.style.left = x * 100 + '%'; i.style.top = y * 100 + '%';
  i.style.cursor = x === .5 ? 'ns-resize' : y === .5 ? 'ew-resize' : x === y ? 'nwse-resize' : 'nesw-resize'; i.pos = [x, y]; $('cropBox').append(i);
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), MIN = 0.03;
$('cropWrap').addEventListener('pointerdown', e => {
  e.preventDefault();
  const w = $('cropWrap'), r = w.getBoundingClientRect(), at = ev => [clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1)];
  const [sx, sy] = at(e), start = cr, h = e.target.pos, move = !h && e.target === $('cropBox') && (cr.x0 > 0 || cr.y0 > 0 || cr.x1 < 1 || cr.y1 < 1);
  w.setPointerCapture(e.pointerId);
  const mv = ev => {
    const [x, y] = at(ev);
    if (h) { cr = { ...cr };
      if (h[0] === 0) cr.x0 = Math.min(x, cr.x1 - MIN); if (h[0] === 1) cr.x1 = Math.max(x, cr.x0 + MIN);
      if (h[1] === 0) cr.y0 = Math.min(y, cr.y1 - MIN); if (h[1] === 1) cr.y1 = Math.max(y, cr.y0 + MIN);
    } else if (move) {
      const dx = clamp(x - sx, -start.x0, 1 - start.x1), dy = clamp(y - sy, -start.y0, 1 - start.y1);
      cr = { x0: start.x0 + dx, x1: start.x1 + dx, y0: start.y0 + dy, y1: start.y1 + dy };
    } else if (Math.abs(x - sx) > MIN && Math.abs(y - sy) > MIN) cr = { x0: Math.min(x, sx), x1: Math.max(x, sx), y0: Math.min(y, sy), y1: Math.max(y, sy) };
    showCrop();
  };
  w.addEventListener('pointermove', mv);
  const up = () => { w.removeEventListener('pointermove', mv); w.removeEventListener('pointerup', up); w.removeEventListener('pointercancel', up); };
  w.addEventListener('pointerup', up); w.addEventListener('pointercancel', up);
});
for (const id of ['cL', 'cT', 'cR', 'cB']) {
  $(id).addEventListener('input', () => {
    const v = clamp(+$(id).value / 100 || 0, 0, 1);
    cr = { ...cr };
    if (id === 'cL') cr.x0 = Math.min(v, cr.x1 - MIN); if (id === 'cT') cr.y0 = Math.min(v, cr.y1 - MIN);
    if (id === 'cR') cr.x1 = Math.max(1 - v, cr.x0 + MIN); if (id === 'cB') cr.y1 = Math.max(1 - v, cr.y0 + MIN);
    showCrop(id);
  });
  $(id).addEventListener('change', () => showCrop());
}
$('cReset').onclick = () => { cr = FULL; showCrop(); };
async function editCrop(list = items.filter(i => selected.has(i.id))) {
  const sel = list.filter(i => i.kind === 'page'); if (!sel.length) return;
  const it = sel[0], src = sources.get(it.src), p = src.pages[it.page], rot = mod360(it.rot);
  let [w, h] = rot % 180 ? [p.h, p.w] : [p.w, p.h];
  const k = Math.min(Math.min(innerWidth * .8, 860) / w, Math.max(220, innerHeight - 330) / h); w *= k; h *= k;
  let img; try { img = await renderBase(src, it.page, Math.max(w, h) * devicePixelRatio); } catch { return say('This page cannot be shown, so it cannot be cropped here.', true); }
  const cv = document.querySelector('#cropWrap canvas');
  paint(cv, img, null, rot, w * devicePixelRatio, h * devicePixelRatio); cv.style.width = w + 'px'; cv.style.height = h + 'px';
  $('cTitle').textContent = sel.length > 1 ? `Crop ${sel.length} pages` : 'Crop page';
  cr = turnRect(it.crop || FULL, rot); showCrop();
  if (!await ask($('dCrop'))) return;
  const full = cr.x0 <= .0005 && cr.y0 <= .0005 && cr.x1 >= .9995 && cr.y1 >= .9995;
  patch(new Set(sel.map(i => i.id)), i => ({ crop: full ? null : turnRect(cr, -i.rot) }));
}
const ACTIONS = {
  rotL: () => patch(selected, i => ({ rot: mod360((i.rot || 0) - 90) })),
  rotR: () => patch(selected, i => ({ rot: mod360((i.rot || 0) + 90) })),
  crop: editCrop, title: editTitles,
  dup: () => { const n = []; const next = items.flatMap(i => { if (!selected.has(i.id)) return [i]; const c = newItem({ ...i, id: undefined, mark: '' }); c.id = uid++; n.push(c.id); return [i, c]; }); commit(next, n); },
  del: () => {
    const k = items.findIndex(i => selected.has(i.id)); commit(items.filter(i => !selected.has(i.id)), []);
    const f = items[Math.min(k, items.length - 1)]; if (f) { anchor = f.id; renderSel(); tiles.get(f.id).focus({ preventScroll: true }); }
  },
};
$('bar').addEventListener('click', e => { const a = e.target.dataset?.do; if (a && selected.size) ACTIONS[a](); });
$('moveForm').addEventListener('submit', e => {
  e.preventDefault(); if (!selected.size) return;
  const rest = items.filter(i => !selected.has(i.id)), mov = items.filter(i => selected.has(i.id)), k = clamp(+$('moveTo').value - 1, 0, rest.length);
  commit([...rest.slice(0, k), ...mov, ...rest.slice(k)]); tiles.get(mov[0].id).scrollIntoView({ block: 'nearest' }); $('moveTo').value = '';
});
$('selAll').onclick = () => { selected = new Set(items.map(i => i.id)); renderSel(); };
$('selNone').onclick = () => { selected = new Set(); renderSel(); };

/* ---------- Mouse, keyboard, drag ---------- */
const grid = $('grid'), mat = $('mat');
function select(id, e) {
  if (e.shiftKey && anchor) {
    const a = items.findIndex(i => i.id === anchor), b = items.findIndex(i => i.id === id);
    items.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(i => selected.add(i.id));
  } else {
    selected.has(id) ? selected.delete(id) : selected.add(id); // a plain click never drops the other selected pages
    anchor = id;
  }
  renderSel();
}
const tileOf = e => e.target.closest?.('.tile');
grid.addEventListener('click', e => { const t = tileOf(e); if (t) { select(t.item.id, e); t.focus({ preventScroll: true }); } });
const openItem = it => it.kind === 'text' ? editText(it) : it.kind === 'page' && editCrop([it]);
grid.addEventListener('dblclick', e => { const t = tileOf(e); if (t && !e.ctrlKey && !e.shiftKey) openItem(t.item); });
grid.addEventListener('keydown', e => {
  const t = tileOf(e); if (!t) return;
  const i = items.indexOf(t.item), cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
  if (d) {
    e.preventDefault();
    if (e.altKey) {
      const ids = selected.has(t.item.id) ? selected : new Set([t.item.id]);
      const pos = items.map((x, k) => ids.has(x.id) ? k : -1).filter(k => k >= 0);
      const to = d < 0 ? pos[0] + d : pos.at(-1) + 1 + d;
      if (to >= 0 && to <= items.length) { moveTo(ids, to); t.focus(); }
      return;
    }
    const n = items[i + d]; if (!n) return;
    if (e.shiftKey) select(n.id, e); else { anchor = n.id; renderSel(); }
    tiles.get(n.id).focus();
  } else if (e.key === ' ') { e.preventDefault(); select(t.item.id, {}); }
  else if (e.key === 'Enter') { e.preventDefault(); openItem(t.item); }
});
addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]') || !$('busy').hidden) return;
  const typing = e.target.matches?.('input:not([type=checkbox]):not([type=range]),textarea,select'), c = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (c && k === 's') { e.preventDefault(); if (items.length) savePdf(); }
  if (typing) return;
  if (c && k === 'a') { e.preventDefault(); selected = new Set(items.map(i => i.id)); renderSel(); }
  else if (c && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); step(future, past); }
  else if (c && k === 'z') { e.preventDefault(); step(past, future); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) { e.preventDefault(); ACTIONS.del(); }
  else if (e.key === 'Escape') { selected = new Set(); renderSel(); }
});
let dragging = null, drop = null; // dragging = ids being moved
const clearDrop = () => { grid.querySelectorAll('.before,.after').forEach(t => t.classList.remove('before', 'after')); mat.classList.remove('over'); };
grid.addEventListener('dragstart', e => {
  const t = tileOf(e); if (!t) return;
  dragging = selected.has(t.item.id) ? new Set(selected) : new Set([t.item.id]);
  e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'pages');
  setTimeout(() => dragging?.forEach(id => tiles.get(id)?.classList.add('drag')));
});
grid.addEventListener('dragend', () => { dragging = null; clearDrop(); tiles.forEach(t => t.classList.remove('drag')); });
addEventListener('dragover', e => {
  const files = e.dataTransfer.types.includes('Files'); if (!dragging && !files) return;
  e.preventDefault(); clearDrop(); drop = items.length;
  if (!mat.contains(e.target)) { if (!files) { e.dataTransfer.dropEffect = 'none'; drop = null; } return; }
  let best, dist = Infinity;
  for (const t of tiles.values()) { const r = t.getBoundingClientRect(), dy = e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0, dx = Math.abs(e.clientX - (r.left + r.width / 2)), d = dy * 1000 + dx; if (d < dist) { dist = d; best = t; } }
  if (!best) return mat.classList.add('over');
  const r = best.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
  best.classList.add(after ? 'after' : 'before'); drop = items.indexOf(best.item) + (after ? 1 : 0);
});
addEventListener('dragleave', e => { if (!e.relatedTarget) clearDrop(); });
addEventListener('drop', e => {
  e.preventDefault(); clearDrop();
  if (dragging) { if (drop !== null) moveTo(dragging, drop); dragging = null; }
  else if (e.dataTransfer.files.length && !document.querySelector('dialog[open]')) addFiles(e.dataTransfer.files, drop ?? items.length);
});
addEventListener('paste', e => { if (e.clipboardData.files.length && !document.querySelector('dialog[open]')) { e.preventDefault(); addFiles(e.clipboardData.files); } });

/* ---------- Building the PDF ---------- */
// Splits pages into output sheets. Title pages always get a sheet of their own.
function sheets(list) {
  const n = +S.nup, out = []; let open = null;
  list.forEach((it, i) => {
    if (n === 1 || it.kind === 'text') { out.push([i]); open = null; }
    else { if (!open || open.length === n) out.push(open = []); open.push(i); }
  });
  return out;
}
function exifOrientation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    for (let o = 2; o < b.length - 4;) {
      const mk = v.getUint16(o); if (mk === 0xffda || mk < 0xff00) break;
      if (mk === 0xffe1 && v.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = v.getUint16(t) === 0x4949, d = t + v.getUint32(t + 4, le);
        for (let i = 0; i < v.getUint16(d, le); i++) if (v.getUint16(d + 2 + i * 12, le) === 0x112) return v.getUint16(d + 10 + i * 12, le);
      }
      o += 2 + v.getUint16(o + 2);
    }
  } catch {}
  return 1;
}
async function embedImage(doc, src, crop) {
  const jpg = src.type === 'image/jpeg', png = src.type === 'image/png', small = S.img === 'small';
  if (!crop && !small) {
    // Untouched files go in as they are, with no loss of quality.
    try { if (jpg && exifOrientation(src.bytes) === 1) return await doc.embedJpg(src.bytes); if (png) return await doc.embedPng(src.bytes); } catch {}
  }
  const c = crop || FULL, b = src.bitmap, w = (c.x1 - c.x0) * b.width, h = (c.y1 - c.y0) * b.height, k = small ? Math.min(1, 2000 / Math.max(w, h)) : 1;
  const cv = document.createElement('canvas'); cv.width = Math.max(1, Math.round(w * k)); cv.height = Math.max(1, Math.round(h * k));
  const g = cv.getContext('2d'); g.imageSmoothingQuality = 'high';
  const lossless = !small && (png || /gif|bmp/.test(src.type));
  if (!lossless) { g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height); }
  g.drawImage(b, c.x0 * b.width, c.y0 * b.height, w, h, 0, 0, cv.width, cv.height);
  const blob = await new Promise(r => cv.toBlob(r, lossless ? 'image/png' : 'image/jpeg', small ? .8 : .94));
  if (!blob) throw new Error(`${src.name} is too large to process`);
  const bytes = await blob.arrayBuffer();
  return lossless ? doc.embedPng(bytes) : doc.embedJpg(bytes);
}

// Prepares a source PDF for copying.
//  - Form fields (and, when pages are rescaled, notes and highlights) are printed onto the page, so their contents survive.
//  - References to other pages are cut, so pages you removed are not carried along inside the new file.
function prepare(doc, pages, bakeAll) {
  const ctx = doc.context, all = doc.getPages(), index = new Map(all.map((p, i) => [p.ref.toString(), i]));
  const annotsOf = p => { const a = p.node.Annots(); return a ? a.asArray().map(r => [r, ctx.lookup(r)]).filter(x => x[1] instanceof PDFDict) : []; };
  const sub = d => ctx.lookup(d.get(N('Subtype')))?.toString();
  if (pages.some(i => annotsOf(all[i]).some(([, d]) => sub(d) === '/Widget' && !d.get(N('AP'))))) { try { doc.getForm().updateFieldAppearances(); } catch {} }
  for (const i of pages) {
    const page = all[i], keep = [];
    for (const k of ['B', 'AA', 'StructParents']) page.node.delete(N(k));
    for (const [ref, d] of annotsOf(page)) {
      const type = sub(d), widget = type === '/Widget';
      if (widget || (bakeAll && type !== '/Popup' && type !== '/Link')) { try { bake(ctx, page, d); } catch {} continue; }
      if (bakeAll) continue;
      for (const k of ['P', 'AA', 'Parent']) d.delete(N(k));
      if (type === '/Link') {
        const act = ctx.lookup(d.get(N('A'))), goTo = act instanceof PDFDict && ctx.lookup(act.get(N('S')))?.toString() === '/GoTo';
        const dest = ctx.lookup(d.get(N('Dest')) || (goTo ? act.get(N('D')) : undefined));
        if (d.get(N('Dest')) || goTo) {
          d.delete(N('Dest')); d.delete(N('A'));
          const target = dest instanceof PDFArray && dest.size() ? index.get(dest.get(0).toString()) : undefined;
          if (target === undefined) continue;
          d.set(N('CombinerTarget'), PDFNumber.of(target));
        }
      }
      keep.push(ref);
    }
    if (page.node.Annots()) { if (keep.length) page.node.set(N('Annots'), ctx.obj(keep)); else page.node.delete(N('Annots')); }
  }
}
function bake(ctx, page, d) {
  const flags = ctx.lookup(d.get(N('F'))); if (flags && flags.asNumber() & 0x22) return;
  const ap = ctx.lookup(d.get(N('AP'))); if (!ap) return;
  let ref = ap.get(N('N')), form = ctx.lookup(ref);
  if (form instanceof PDFDict) { const as = d.get(N('AS')); ref = as && form.get(ctx.lookup(as)); form = ctx.lookup(ref); }
  if (!(form instanceof PDFStream)) return;
  if (!(ref instanceof PDFRef)) ref = ctx.register(form);
  const nums = (dict, k) => ctx.lookup(dict.get(N(k)))?.asArray().map(x => ctx.lookup(x).asNumber());
  const bb = nums(form.dict, 'BBox'), m = nums(form.dict, 'Matrix') || [1, 0, 0, 1, 0, 0], r = nums(d, 'Rect');
  const xs = [], ys = [];
  for (const x of [bb[0], bb[2]]) for (const y of [bb[1], bb[3]]) { xs.push(m[0] * x + m[2] * y + m[4]); ys.push(m[1] * x + m[3] * y + m[5]); }
  const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0; if (!w || !h) return;
  const rx = Math.min(r[0], r[2]), ry = Math.min(r[1], r[3]), sx = Math.abs(r[2] - r[0]) / w, sy = Math.abs(r[3] - r[1]) / h;
  form.dict.set(N('Type'), N('XObject')); form.dict.set(N('Subtype'), N('Form'));
  const key = page.node.newXObject('Baked', ref);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, rx - x0 * sx, ry - y0 * sy), drawObject(key), popGraphicsState());
}
function visibleBox(page) {
  const m = page.getMediaBox(), c = page.getCropBox();
  const x = Math.max(m.x, c.x), y = Math.max(m.y, c.y), r = Math.min(m.x + m.width, c.x + c.width), t = Math.min(m.y + m.height, c.y + c.height);
  return r > x && t > y ? { x, y, w: r - x, h: t - y } : { x: m.x, y: m.y, w: m.width, h: m.height };
}
// Crop fractions (as seen on screen) to a box in the page's own coordinates.
function cropBox(page, crop) {
  const b = visibleBox(page), c = turnRect(crop || FULL, -page.getRotation().angle);
  return { x: b.x + c.x0 * b.w, y: b.y + (1 - c.y1) * b.h, w: (c.x1 - c.x0) * b.w, h: (c.y1 - c.y0) * b.h };
}

async function build(list) {
  const doc = await PDFDocument.create(), orig = S.paper === 'orig';
  const fonts = { r: await doc.embedFont(StandardFonts.Helvetica), b: await doc.embedFont(StandardFonts.HelveticaBold) };
  const ink = rgb(.07, .07, .07);
  const clean = t => t.replace(/[\t\r\n]+/g, ' ');
  const letters = new Set(fonts.r.getCharacterSet()), plain = t => [...t].every(ch => letters.has(ch.codePointAt(0)));
  const width = (t, size, bold) => { t = clean(t); return plain(t) ? fonts[bold ? 'b' : 'r'].widthOfTextAtSize(t, size) : measure(t, size, bold); };
  // Built-in PDF fonts only cover Western letters; anything else is drawn as a sharp picture.
  async function write(page, t, x, y, size, bold, ang = 0) {
    t = clean(t); if (!t) return;
    if (plain(t)) return page.drawText(t, { x, y, size, font: fonts[bold ? 'b' : 'r'], rotate: degrees(ang), color: ink });
    const w = measure(t, size, bold) + 2, h = size * 1.6, down = size * .45, cv = document.createElement('canvas');
    cv.width = Math.ceil(w * 4); cv.height = Math.ceil(h * 4);
    const g = cv.getContext('2d'); g.scale(4, 4); g.font = cssFont(size, bold); g.fillStyle = '#121212'; g.fillText(t, 0, h - down);
    const img = await doc.embedPng(cv.toDataURL('image/png')), a = ang * Math.PI / 180;
    page.drawImage(img, { x: x + down * Math.sin(a), y: y - down * Math.cos(a), width: w, height: h, rotate: degrees(ang) });
  }

  // Load each source once and bring over the pages that are used.
  const content = new Map(), srcIds = [...new Set(list.filter(i => i.kind === 'page').map(i => i.src))];
  for (const [k, id] of srcIds.entries()) {
    const src = sources.get(id), its = list.filter(i => i.src === id);
    await busy(`Adding file ${k + 1} of ${srcIds.length}`);
    try {
      if (src.kind === 'image') {
        const done = new Map();
        for (const it of its) { const key = JSON.stringify(it.crop); if (!done.has(key)) done.set(key, await embedImage(doc, src, it.crop)); content.set(it.id, { img: done.get(key), rot: mod360(it.rot) }); }
        continue;
      }
      const sd = await PDFDocument.load(src.bytes, { password: src.password, updateMetadata: false, parseSpeed: ParseSpeeds.Fast });
      prepare(sd, [...new Set(its.map(i => i.page))], !orig);
      const pages = sd.getPages();
      if (orig) {
        (await doc.copyPages(sd, its.map(i => i.page))).forEach((p, j) => {
          // Two copies of one page must not share a content list, or edits to one show on both.
          const c = p.node.Contents(); if (c instanceof PDFArray) p.node.set(N('Contents'), c.clone());
          content.set(its[j].id, { page: p });
        });
      } else {
        const drawn = its.filter(i => pages[i.page].node.Contents()), boxes = its.map(i => cropBox(pages[i.page], i.crop));
        its.forEach((it, j) => content.set(it.id, { box: boxes[j], rot: mod360(pages[it.page].getRotation().angle + it.rot) }));
        (await doc.embedPages(drawn.map(i => pages[i.page]), drawn.map(i => { const b = content.get(i.id).box; return { left: b.x, bottom: b.y, right: b.x + b.w, top: b.y + b.h }; })))
          .forEach((e, j) => content.get(drawn[j].id).emb = e);
      }
    } catch (e) { console.error(e); throw new Error(`${src.name}: ${e.message}`); }
  }

  // Header, footer and page numbers share six positions.
  const groups = sheets(list), total = groups.length, fs = +S.fsize, edge = 20;
  const slotsFor = k => {
    const o = {}, put = (p, t) => { if (t) o[p] = o[p] ? o[p] + '  |  ' + t : t; };
    put(S.headPos, S.head); put(S.footPos, S.foot);
    if (S.num && k >= S.numSkip) { const n = S.numStart + k - S.numSkip, t = S.numStart + total - S.numSkip - 1; put(S.numPos, { n: `${n}`, p: `Page ${n}`, nt: `${n} / ${t}`, pt: `Page ${n} of ${t}` }[S.numFmt]); }
    return o;
  };
  const any = p => (S.head && S.headPos[0] === p) || (S.foot && S.footPos[0] === p) || (S.num && S.numPos[0] === p);
  const mm = S.margin * 72 / 25.4, band = p => any(p) ? Math.max(mm, edge + fs * 1.8) : mm;

  // Draws an image or embedded page, turned clockwise by rot, filling the visible area w x h at (x, y).
  const place = (page, c, x, y, w, h) => {
    const at = { 0: [x, y], 90: [x, y + h], 180: [x + w, y + h], 270: [x + w, y] }[c.rot], [a, b] = c.rot % 180 ? [h, w] : [w, h];
    const o = { x: at[0], y: at[1], width: a, height: b, rotate: degrees(-c.rot) };
    if (c.img) page.drawImage(c.img, o); else if (c.emb) page.drawPage(c.emb, o);
  };
  const refs = [], pageRefOf = new Map(); // list index -> output page
  for (const [k, group] of groups.entries()) {
    if (k % 25 === 0) await busy(`Building page ${k + 1} of ${total}`);
    const it = list[group[0]], c = content.get(it.id);
    let page, W, H, at = (u, v) => [u, v], ang = 0;
    if (c?.page) {
      page = doc.addPage(c.page);
      const b = cropBox(page, it.crop);
      if (it.crop) { page.setMediaBox(b.x, b.y, b.w, b.h); for (const n of ['TrimBox', 'BleedBox', 'ArtBox']) page.node.delete(N(n)); }
      page.setCropBox(b.x, b.y, b.w, b.h);
      ang = mod360(page.getRotation().angle + it.rot); page.setRotation(degrees(ang));
      [W, H] = ang % 180 ? [b.h, b.w] : [b.w, b.h];
      // Position on the page as seen -> the page's own coordinates.
      at = (u, v) => { const [x, y] = { 0: [u, v], 90: [b.w - v, u], 180: [b.w - u, b.h - v], 270: [v, b.h - u] }[ang]; return [b.x + x, b.y + y]; };
    } else {
      const [iw, ih] = sizeOf(group[0], list);
      const text = it.kind === 'text', n = text ? 1 : +S.nup;
      if (orig || text) [W, H] = [iw, ih];
      const fit = (pw, ph) => { // best grid for this direction
        const grids = { 1: [[1, 1]], 2: [[1, 2], [2, 1]], 4: [[2, 2]], 6: [[2, 3], [3, 2]], 9: [[3, 3]] }[n], aw = pw - 2 * mm, ah = ph - band('t') - band('b');
        return grids.map(([cx, cy]) => ({ cx, cy, s: Math.min((aw - (cx - 1) * 10) / cx / iw, (ah - (cy - 1) * 10) / cy / ih) })).sort((a, b) => b.s - a.s)[0];
      };
      let g;
      if (!orig && !text) {
        const [pw, ph] = PAPER[S.paper], P = fit(pw, ph), L = fit(ph, pw), wide = S.orient === 'l' || (S.orient === 'auto' && L.s > P.s);
        [W, H, g] = wide ? [ph, pw, L] : [pw, ph, P];
      }
      page = doc.addPage([W, H]);
      if (text) for (const l of layoutTitle(it, W, H, width)) await write(page, l.text, l.x, H - l.y, l.size, l.bold);
      else if (orig) { if (c) place(page, c, 0, 0, W, H); }
      else {
        const cw = (W - 2 * mm - (g.cx - 1) * 10) / g.cx, ch = (H - band('t') - band('b') - (g.cy - 1) * 10) / g.cy;
        if (cw < 10 || ch < 10) throw new Error('the margins leave no room for the pages');
        for (const [j, li] of group.entries()) {
          const x = mm + (j % g.cx) * (cw + 10), top = H - band('t') - Math.floor(j / g.cx) * (ch + 10), el = list[li];
          let room = ch;
          if (el.head) { const hs = Math.min(14, 14 * cw / width(el.head, 14, true)); await write(page, el.head, x, top - hs, hs, true); room -= 22; }
          const cc = content.get(el.id); if (!cc) continue;
          const [w, h] = sizeOf(li, list), s = Math.min(cw / w, room / h);
          place(page, cc, x + (cw - w * s) / 2, top - (ch - room) - (room + h * s) / 2, w * s, h * s);
        }
      }
    }
    refs.push(page); group.forEach(i => pageRefOf.set(i, page));
    const slots = slotsFor(k);
    for (const [p, t] of Object.entries(slots)) {
      const size = Math.min(fs, fs * (W - 2 * edge) / width(t, fs)), w = width(t, size);
      const [x, y] = at(p[1] === 'l' ? edge : p[1] === 'r' ? W - edge - w : (W - w) / 2, p[0] === 't' ? H - edge - size * .8 : edge);
      await write(page, t, x, y, size, false, ang);
    }
    if (orig && it.head) {
      const size = Math.min(14, 14 * (W - 2 * edge) / width(it.head, 14, true));
      const [x, y] = at(edge, H - edge - size - (Object.keys(slots).some(s => s[0] === 't') ? fs * 1.6 : 0));
      await write(page, it.head, x, y, size, true, ang);
    }
  }

  await busy('Finishing');
  // Reconnect links between pages of the same source file.
  if (orig) for (const it of list) for (const a of content.get(it.id)?.page?.node.Annots()?.asArray() || []) {
    const d = doc.context.lookup(a), t = d instanceof PDFDict && d.get(N('CombinerTarget')); if (!t) continue;
    d.delete(N('CombinerTarget'));
    const to = list.findIndex(x => x.src === it.src && x.page === t.asNumber());
    if (to >= 0) d.set(N('Dest'), doc.context.obj([pageRefOf.get(to).ref, N('Fit')]));
  }
  if (S.marks) {
    const marks = []; let last;
    list.forEach((it, i) => {
      const t = it.mark || (it.kind === 'text' ? clean(it.title) : it.kind === 'page' && it.src !== last ? sources.get(it.src).label : '');
      if (t) marks.push([t, pageRefOf.get(i).ref]);
      if (it.kind === 'page') last = it.src; else if (it.kind === 'text') last = null;
    });
    if (marks.length) {
      const ctx = doc.context, root = ctx.nextRef(), rs = marks.map(() => ctx.nextRef());
      marks.forEach(([t, ref], i) => {
        const d = ctx.obj({ Parent: root, Dest: [ref, 'XYZ', null, null, null] }); d.set(N('Title'), PDFHexString.fromText(t));
        if (i) d.set(N('Prev'), rs[i - 1]); if (rs[i + 1]) d.set(N('Next'), rs[i + 1]); ctx.assign(rs[i], d);
      });
      ctx.assign(root, ctx.obj({ Type: 'Outlines', First: rs[0], Last: rs.at(-1), Count: rs.length }));
      doc.catalog.set(N('Outlines'), root); doc.catalog.set(N('PageMode'), N('UseOutlines'));
    }
  }
  if (S.title) doc.setTitle(S.title, { showInWindowTitleBar: true });
  if (S.author) doc.setAuthor(S.author);
  doc.setProducer('PDF Combiner'); doc.setCreator('PDF Combiner');
  await doc.flush(); sweep(doc.context);
  return doc.save();
}
// Drops every object the finished document does not use.
function sweep(ctx) {
  const keep = new Set(), todo = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.ID].filter(Boolean);
  while (todo.length) {
    const o = todo.pop();
    if (o instanceof PDFRef) { const k = o.toString(); if (!keep.has(k)) { keep.add(k); const t = ctx.lookup(o); if (t) todo.push(t); } }
    else if (o instanceof PDFDict) todo.push(...o.values());
    else if (o instanceof PDFArray) for (const x of o.asArray()) todo.push(x);
    else if (o instanceof PDFStream) todo.push(o.dict);
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!keep.has(ref.toString())) ctx.delete(ref);
}

/* ---------- Saving ---------- */
function download(bytes, name, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([bytes], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const fileName = ext => (S.name.trim().replace(/[\\/:*?"<>|]/g, '-').replace(/\.pdf$/i, '') || 'Combined') + ext;
async function make() {
  try { await busy('Starting'); return await build(items); }
  catch (e) { say(`Could not make the PDF. ${e.message}`, true); return null; }
  finally { await busy(); }
}
async function savePdf(ready) {
  const bytes = ready || await make(); if (!bytes) return;
  download(bytes, fileName('.pdf'), 'application/pdf'); dirty = false;
  const mb = bytes.length / 1048576; say(`Saved ${fileName('.pdf')} (${mb < 1 ? Math.ceil(bytes.length / 1024) + ' KB' : mb.toFixed(1) + ' MB'}) to your downloads.`);
}
let previewBytes, previewUrl;
$('preview').onclick = async () => {
  previewBytes = await make(); if (!previewBytes) return;
  previewUrl = URL.createObjectURL(new Blob([previewBytes], { type: 'application/pdf' }));
  document.querySelector('#dPreview iframe').src = previewUrl; $('dPreview').showModal();
};
$('dPreview').addEventListener('close', () => { document.querySelector('#dPreview iframe').src = 'about:blank'; URL.revokeObjectURL(previewUrl); previewBytes = null; });
$('pvClose').onclick = () => $('dPreview').close();
$('pvSave').onclick = () => { const b = previewBytes; $('dPreview').close(); savePdf(b); };
$('save').onclick = () => savePdf();

// Project file: 4-byte header length, JSON, then the original files one after another.
$('saveProj').onclick = () => {
  const src = [...sources.values()];
  const head = new TextEncoder().encode(JSON.stringify({ v: 1, S, items, src: src.map(s => ({ id: s.id, name: s.name, label: s.label, type: s.type, color: s.color, size: s.bytes.length })) }));
  const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, head.length);
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([len, head, ...src.map(s => s.bytes)])); a.download = fileName('.pdfcombine'); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000); dirty = false; say(`Saved ${a.download} to your downloads. Use Open project to carry on later.`);
};
async function loadProject(file) {
  if (dirty && items.length && !confirm('Opening a project replaces the pages you have now. Continue?')) return;
  try {
    await busy(`Opening ${file.name}`);
    const b = new Uint8Array(await file.arrayBuffer()), n = new DataView(b.buffer).getUint32(0), p = JSON.parse(new TextDecoder().decode(b.subarray(4, 4 + n)));
    let o = 4 + n; const map = new Map(), loaded = [];
    for (const m of p.src) { const s = await openSource(m.name, m.type, b.slice(o, o += m.size)); s.label = m.label; s.color = m.color; map.set(m.id, s.id); loaded.push(s); }
    sources.clear(); loaded.forEach(s => sources.set(s.id, s));
    items = p.items.map(i => ({ ...i, id: uid++, ...(i.src && { src: map.get(i.src) }) }));
    S = { ...DEFAULTS, ...p.S }; past = []; future = []; selected = new Set(); showSettings(); render(); dirty = false;
  } catch (e) { say(`Could not open ${file.name}. ${e instanceof SyntaxError || e instanceof RangeError ? 'It is not a project file from this tool.' : e.message}`, true); }
  finally { await busy(); }
}

/* ---------- Wiring ---------- */
$('add').onclick = $('add2').onclick = () => $('file').click();
$('file').onchange = async () => { const f = [...$('file').files]; $('file').value = ''; await addFiles(f); };
$('openProj').onclick = () => $('projFile').click();
$('projFile').onchange = () => { const f = $('projFile').files[0]; $('projFile').value = ''; if (f) loadProject(f); };
$('addText').onclick = () => editText();
$('addBlank').onclick = () => insert(newItem({ kind: 'blank', rot: 0 }));
$('undo').onclick = () => step(past, future);
$('redo').onclick = () => step(future, past);
$('zoom').oninput = () => { grid.style.setProperty('--z', $('zoom').value + 'px'); tiles.forEach(drawTile); };
addEventListener('beforeunload', e => { if (dirty && items.length) e.preventDefault(); });
showSettings(); render();
