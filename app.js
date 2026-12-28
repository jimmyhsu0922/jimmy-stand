const $ = id => document.getElementById(id);
const CLIENT_ID = (window.CLIENT_ID || '').trim();
const uid = () => crypto.randomUUID();
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const collator = new Intl.Collator('zh-Hant-TW', { numeric: true });

let toastTimer;
function toast(msg) {
  const t = $('toast');
  const top = [...document.querySelectorAll('dialog[open]')].pop() || document.fullscreenElement || document.body;
  top.append(t);
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

/* ───────── 裝置內的資料 ───────── */
const dbReady = new Promise((ok, no) => {
  const r = indexedDB.open('jimmy-stand', 1);
  r.onupgradeneeded = () => ['scores', 'blobs', 'thumbs', 'kv'].forEach(s => r.result.createObjectStore(s));
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function idb(store, mode, fn) {
  const db = await dbReady;
  return new Promise((ok, no) => {
    const tx = db.transaction(store, mode); const r = fn(tx.objectStore(store));
    tx.oncomplete = () => ok(r && r.result); tx.onerror = tx.onabort = () => no(tx.error);
  });
}
const get = (s, k) => idb(s, 'readonly', o => o.get(k));
const put = (s, k, v) => idb(s, 'readwrite', o => o.put(v, k));
const del = (s, k) => idb(s, 'readwrite', o => o.delete(k));
const keys = s => idb(s, 'readonly', o => o.getAllKeys());

let scores = new Map();      // id → 樂譜資料
let opened = {}, view = {};  // 只屬於這台裝置：上次看的時間、看譜設定
let dirty = {};              // 還沒同步到雲端的樂譜
let cloud = {};              // folderId、email、lastSync

async function saveScore(s, touched = true) {
  if (touched) { s.updatedAt = Math.max(Date.now(), (s.updatedAt || 0) + 1); dirty[s.id] = 1; await put('kv', 'dirty', dirty); }
  scores.set(s.id, s);
  await put('scores', s.id, s);
  if (touched) queueSync();
}
const live = () => [...scores.values()].filter(s => !s.deleted && s.type !== 'folder');
// 資料夾也是一筆會同步的資料，所以空資料夾也留得住
const folderRecs = n => [...scores.values()].filter(s => !s.deleted && s.type === 'folder' && (n == null || s.title === n));
const folderNames = () => [...new Set([...folderRecs().map(f => f.title), ...live().map(s => s.folder)].filter(Boolean))].sort(collator.compare);
const folderColor = n => (n && folderRecs(n).find(f => f.color)?.color) || '';
const cleanName = n => n.trim().replace(/^\*+/, '').trim();
const addFolder = n => folderRecs(n).length ? null : saveScore({ id: uid(), type: 'folder', title: n, files: [], addedAt: Date.now() });

/* ───────── 開啟 PDF、圖片 ───────── */
let pdfLib;
async function pdfjs() {
  if (!pdfLib) {
    pdfLib = await import('./pdf/pdf.min.js');
    pdfLib.GlobalWorkerOptions.workerSrc = new URL('pdf/pdf.worker.min.js', document.baseURI).href;
  }
  return pdfLib;
}
function newCanvas(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }

// 統一成同一種介面：n 頁、size(i)、draw(i, 寬度)
async function openPdf(blob) {
  const lib = await pdfjs();
  const here = new URL('pdf/', document.baseURI).href;
  const task = lib.getDocument({
    data: await blob.arrayBuffer(), wasmUrl: here, standardFontDataUrl: here,
    cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/cmaps/', cMapPacked: true });
  const doc = await task.promise;
  const size = async i => { const v = (await doc.getPage(i + 1)).getViewport({ scale: 1 }); return { w: v.width, h: v.height }; };
  // PDF 裡如果有文字，直接取上方最大的那一行
  const bigText = async () => {
    const pg = await doc.getPage(1), H = pg.getViewport({ scale: 1 }).height, { items } = await pg.getTextContent();
    const top = items.filter(t => t.str?.trim() && t.transform[5] > H * .55 && (/[\u3400-\u9fff]/.test(t.str) || /[A-Za-z]{3,}/.test(t.str))).sort((a, b) => b.height - a.height)[0];
    if (!top) return '';
    return items.filter(t => t.str && Math.abs(t.height - top.height) < top.height * .1 && Math.abs(t.transform[5] - top.transform[5]) < top.height * .4).sort((a, b) => a.transform[4] - b.transform[4]).map(t => t.str).join('');
  };
  return {
    n: doc.numPages, size, bigText,
    async draw(i, px) {
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: px / base.width });
      const c = newCanvas(vp.width, vp.height);
      await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
      return c;
    },
    close() { task.destroy(); }
  };
}
async function openImages(blobs) {
  const sizes = [];
  const size = async i => {
    if (!sizes[i]) { const b = await createImageBitmap(blobs[i]); sizes[i] = { w: b.width, h: b.height }; b.close(); }
    return sizes[i];
  };
  return {
    n: blobs.length, size,
    async draw(i, px) {
      const b = await createImageBitmap(blobs[i]);
      const w = Math.min(px, b.width), c = newCanvas(w, w * b.height / b.width);
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(b, 0, 0, c.width, c.height);
      b.close(); return c;
    },
    close() {}
  };
}
async function openDoc(s) {
  const blobs = await Promise.all(s.files.map(f => get('blobs', f.id)));
  if (blobs.some(b => !b)) return null;
  return s.type === 'pdf' ? openPdf(blobs[0]) : openImages(blobs);
}

const toBlob = (c, q) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
async function makeThumb(doc) { return toBlob(await doc.draw(0, 420), .8); }
function chordThumb(text) {
  const c = newCanvas(420, 520), g = c.getContext('2d');
  g.fillStyle = '#FBFAF6'; g.fillRect(0, 0, 420, 520);
  let y = 46;
  for (const l of parseSong(text)) {
    if (y > 520) break;
    if (l.t === 'line') {
      let x = 26; g.font = '700 19px sans-serif';
      const hasCh = l.segs.some(s => s.c), hasTx = l.segs.some(s => s.x.trim());
      for (const s of l.segs) {
        g.font = '19px sans-serif'; const w1 = g.measureText(s.x).width; if (hasTx) { g.fillStyle = '#33434b'; g.fillText(s.x, x, y + (hasCh ? 23 : 0)); }
        g.font = '700 19px sans-serif'; const w2 = s.c ? g.measureText(s.c).width + 9 : 0; if (s.c) { g.fillStyle = '#0F6B63'; g.fillText(s.c, x, y); }
        x += Math.max(w1, w2);
      }
      y += (hasCh && hasTx ? 54 : 30);
    } else if (l.t === 'sec') { g.font = '700 19px serif'; g.fillStyle = '#8A5A12'; g.fillText(l.x, 26, y); y += 30; }
    else if (l.t === 'tab') { g.font = '13px monospace'; g.fillStyle = '#33434b'; for (const r of l.rows) { g.fillText(r, 26, y); y += 17; } y += 10; }
    else y += 14;
  }
  return toBlob(c, .85);
}

const thumbUrl = new Map();
async function loadThumb(s) {
  const tag = s.id + (s.type === 'chord' ? '@' + s.updatedAt : '');
  if (thumbUrl.has(tag)) return thumbUrl.get(tag);
  let b = s.type === 'chord' ? await chordThumb(s.text) : await get('thumbs', s.id);
  if (!b) {
    const doc = await openDoc(s).catch(() => null);
    if (!doc) return null;
    try { b = await makeThumb(doc); } finally { doc.close(); }
    await put('thumbs', s.id, b);
  }
  const u = URL.createObjectURL(b); thumbUrl.set(tag, u); return u;
}

/* ───────── 和弦譜 ───────── */
const CHORD = /^[A-G][#b♯♭]?(?:maj|min|mi|ma|dim|aug|sus|add|m|M|°|ø|Δ|\+|-)?\d*(?:(?:maj|min|sus|add|dim|aug|no|omit|m|M|b|#|♯|♭|\+|-)\d+|sus|\(\S*?\))*(?:\/[A-G][#b♯♭]?)?$/;
const FILL = /^(?:[|:\-–—~%.,()/]+|\(?[xX×]\d+\)?|\d+[xX×]|N\.?C\.?)$/;
const TAB = /^\s*[A-Ga-g]?[#b]?\s*[|:‖]?[-–—\d|hpbrsxXtv~/\\()^=*<>.: ]{8,}$/;
const wide = ch => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;

function chordTokens(line) {
  const out = []; let col = 0, cur = null, chords = 0;
  for (const ch of line.replace(/\t/g, '    ')) {
    if (/\s/.test(ch)) cur = null;
    else { if (!cur) { cur = { x: '', col }; out.push(cur); } cur.x += ch; }
    col += wide(ch);
  }
  for (const [i, t] of out.entries()) {
    const bare = t.x.replace(/^[|(]+|[|),]+$/g, '');
    if (CHORD.test(bare)) { t.ch = true; chords++; }
    else if (!(FILL.test(t.x) || (i === 0 && /[:：]$/.test(t.x)))) return null;
  }
  return chords ? out : null;
}
function cutByCols(text, cols) {
  const parts = cols.map(() => ''); let col = 0, k = -1, head = '';
  for (const ch of text.replace(/\t/g, '    ')) {
    while (k + 1 < cols.length && col >= cols[k + 1]) k++;
    if (k < 0) head += ch; else parts[k] += ch;
    col += wide(ch);
  }
  return [head, ...parts];
}
function parseSong(text) {
  const src = text.replace(/\r/g, '').split('\n'), out = [];
  const isTab = l => TAB.test(l) && (l.match(/[-–—]/g) || []).length >= 6;
  for (let i = 0; i < src.length; i++) {
    const l = src[i].trimEnd();
    if (!l.trim()) { if (out.length && out[out.length - 1].t !== 'gap') out.push({ t: 'gap' }); continue; }
    const dir = l.match(/^\s*\{\s*([a-z_]+)\s*(?::\s*(.*?))?\s*\}\s*$/i);
    if (dir) { if (/^(c|comment|ci|cb|soc|sov|start_of_\w+)$/i.test(dir[1])) { const x = dir[2] || (/^(soc|start_of_chorus)$/i.test(dir[1]) ? '副歌' : ''); if (x) out.push({ t: 'sec', x }); } continue; }
    if (isTab(l)) { const last = out[out.length - 1]; if (last && last.t === 'tab') last.rows.push(l); else out.push({ t: 'tab', rows: [l] }); continue; }
    const br = l.match(/^\s*[[【(（]([^\]】)）]+)[\]】)）]\s*$/);
    if (br && !CHORD.test(br[1])) { out.push({ t: 'sec', x: br[1] }); continue; }
    if (/\[[^\]]+\]/.test(l)) {
      const segs = []; let any = false;
      for (const p of l.split(/(\[[^\]]+\])/)) {
        const m = p.match(/^\[([^\]]+)\]$/);
        if (m && CHORD.test(m[1].trim())) { segs.push({ c: m[1].trim(), x: '' }); any = true; }
        else if (p) { if (segs.length && !segs[segs.length - 1].x) segs[segs.length - 1].x = p; else segs.push({ c: '', x: p }); }
      }
      if (any) { out.push({ t: 'line', segs }); continue; }
    }
    const tk = chordTokens(l);
    if (tk) {
      const next = src[i + 1] || '';
      const pair = next.trim() && !chordTokens(next) && !isTab(next) && !/^\s*[[{【]/.test(next);
      if (pair) {
        const [head, ...parts] = cutByCols(next.trimEnd(), tk.map(t => t.col));
        const segs = tk.map((t, k) => ({ c: t.x, x: parts[k] }));
        if (head) segs.unshift({ c: '', x: head });
        out.push({ t: 'line', segs }); i++;
      } else out.push({ t: 'line', segs: tk.map(t => ({ c: t.x, x: '' })) });
      continue;
    }
    out.push({ t: 'line', segs: [{ c: '', x: l }] });
  }
  return out;
}
const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const noteNo = n => { const b = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[n[0]]; return (b + (/[#♯]/.test(n[1] || '') ? 1 : /[b♭]/.test(n[1] || '') ? 11 : 0)) % 12; };
// 移調後的調如果習慣用降記號寫（F、Bb、Eb…），就用降記號
function useFlats(root, minor) { return (minor ? [2, 7, 0, 5, 10, 3] : [5, 10, 3, 8, 1]).includes(root); }
function shift(ch, n, flat) {
  if (!n) return ch;
  return ch.replace(/(^|[\/|(])([A-G][#b♯♭]?)(?![a-z]*:)/g, (m, a, r) => a + (flat ? FLAT : SHARP)[(noteNo(r) + n + 120) % 12]);
}
function keyInfo(s, song) {
  let k = s.key;
  if (!k) for (const l of song) { const c = l.t === 'line' && l.segs.find(x => x.c && CHORD.test(x.c)); if (c) { k = c.c.match(/^[A-G][#b♯♭]?(m(?!aj))?/)[0]; break; } }
  return k ? { root: noteNo(k), minor: /m$/.test(k) } : { root: 0, minor: false };
}
function shiftedKey(s) {
  if (!s.key) return '';
  const n = s.type === 'chord' ? s.transpose || 0 : 0, k = keyInfo(s, []);
  return shift(s.key, n, useFlats((k.root + n + 120) % 12, k.minor));
}

/* ───────── 列表畫面 ───────── */
let folder = localStorage.folder || '*', shown = [];
$('sort').value = localStorage.sort || 'recent';
function drawLib() {
  const all = live();
  const names = folderNames();
  const tabs = [['*', '全部', all.length]];
  if (all.some(s => s.fav)) tabs.push(['*fav', '最愛', all.filter(s => s.fav).length]);
  names.forEach(n => tabs.push([n, n, all.filter(s => s.folder === n).length]));
  const loose = all.filter(s => !s.folder).length;
  if (names.length && loose) tabs.push(['*none', '未分類', loose]);
  if (!tabs.some(t => t[0] === folder)) folder = '*';
  $('folders').replaceChildren(...tabs.map(([id, n, c]) => {
    const b = el('button', '', n); b.append(el('small', '', c));
    if (id === folder) b.setAttribute('aria-current', 'true');
    b.onclick = () => { folder = id; localStorage.folder = id; drawLib(); };
    if (id.startsWith('*')) return b;
    const t = el('div', 'ftab'), m = el('button', 'fm'), col = folderColor(id);
    if (col) t.style.setProperty('--fc', col);
    b.className = 'fn'; b.insertAdjacentHTML('afterbegin', '<svg class="fi" aria-hidden="true"><use href="#i-folder"/></svg>');
    m.setAttribute('aria-label', '「' + id + '」的設定'); m.innerHTML = '<svg><use href="#i-lines"/></svg>'; m.onclick = () => folderMenu(id);
    t.append(b, m); return t;
  }));
  const nf = el('button', 'newF', '＋ 新資料夾'); nf.onclick = () => folderForm(); $('folders').append(nf);
  const inF = !folder.startsWith('*') && !$('q').value.trim();

  const q = $('q').value.trim().toLowerCase(), by = $('sort').value;
  const list = all.filter(s => (q || folder === '*' || (folder === '*fav' ? s.fav : folder === '*none' ? !s.folder : s.folder === folder))
    && (!q || [s.title, s.artist, s.folder, s.kind].join(' ').toLowerCase().includes(q)));
  list.sort((a, b) => by === 'title' ? collator.compare(a.title, b.title)
    : by === 'artist' ? collator.compare(a.artist || '\uffff', b.artist || '\uffff') || collator.compare(a.title, b.title)
    : by === 'added' ? b.addedAt - a.addedAt
    : Math.max(opened[b.id] || 0, b.addedAt) - Math.max(opened[a.id] || 0, a.addedAt));
  $('grid').classList.toggle('list', isList()); $('lookIc').setAttribute('href', isList() ? '#i-grid' : '#i-list');
  $('look').title = isList() ? '改看圖片' : '只看名稱'; $('look').setAttribute('aria-label', $('look').title);
  shown = list; $('grid').replaceChildren(...list.map(card)); drawPick();
  const e = $('empty'); e.hidden = list.length > 0;
  if (!list.length) {
    if (inF) e.replaceChildren(el('b', '', '這個資料夾還是空的'), el('span', '', all.length ? '按資料夾旁邊的三條線，選「放入樂譜」，把已經有的樂譜搬進來。' : '按「加入樂譜」，新的樂譜會直接放進這裡。'));
    else e.replaceChildren(el('b', '', all.length ? '這裡沒有符合的樂譜' : '還沒有樂譜'),
      el('span', '', all.length ? '換個關鍵字，或選別的資料夾看看。' : '按「加入樂譜」，放上第一首想練的歌。'));
  }
  drawCloud();
}
const isList = () => localStorage.look === 'list';
$('look').onclick = () => { localStorage.look = isList() ? '' : 'list'; drawLib(); };
function card(s) {
  const d = el('div', 'sc'); d.dataset.id = s.id; const o = el('button', 'open'), sh = el('span', 'sheet');
  const k = shiftedKey(s), names = isList();
  if (!names) loadThumb(s).then(u => {
    if (u) { const i = el('img'); i.alt = ''; i.src = u; sh.prepend(i); }
    else sh.prepend(el('em', '', s.files.length && !s.files.every(f => f.driveId) ? '等另一台裝置上傳' : '按雲朵同步後就能看'));
  }).catch(() => sh.prepend(el('em', '', '無法預覽')));
  const fc = folderColor(s.folder); if (fc) { const sp = el('span', 'spine'); sp.style.setProperty('--fc', fc); (names ? o : sh).append(sp); }
  if (k && !names) sh.append(el('span', 'keyTag', k));
  const nm = el('span', 'nm', s.title); if (s.fav) nm.prepend(el('span', 'star', '★ '));
  if (names) { o.append(nm); if (s.artist) o.append(el('span', 'by', s.artist)); if (k) o.append(el('span', 'k', k)); }
  else o.append(sh, nm, el('span', 'by', s.artist || s.kind));
  o.onclick = () => { if (heldAt && Date.now() - heldAt < 700) { heldAt = 0; return; } picked ? togglePick(s.id) : openReader(s.id); };
  holdable(o, s.id);
  const m = el('button', 'more'); m.setAttribute('aria-label', '編輯「' + s.title + '」');
  m.innerHTML = '<svg><use href="#i-more"/></svg>'; m.onclick = () => editForm(s);
  d.append(o, m); return d;
}
$('q').oninput = drawLib;
$('sort').onchange = () => { localStorage.sort = $('sort').value; drawLib(); };

/* ───────── 長按選取、整批搬資料夾 ───────── */
let picked = null, heldAt = 0;   // picked：選取中的樂譜 id；沒在選取時是 null
function holdable(o, id) {
  let timer, x, y;
  const stop = () => clearTimeout(timer);
  const hold = () => { stop(); heldAt = Date.now(); navigator.vibrate?.(18); if (!picked) startPick(id); else togglePick(id); };
  o.addEventListener('pointerdown', e => { if (e.button) return; heldAt = 0; x = e.clientX; y = e.clientY; stop(); timer = setTimeout(hold, 450); });
  o.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) stop(); });
  for (const t of ['pointerup', 'pointercancel', 'pointerleave']) o.addEventListener(t, () => { stop(); if (heldAt) heldAt = Date.now(); });
  // 手機的長按選單、電腦的右鍵，都改成選取
  o.addEventListener('contextmenu', e => { e.preventDefault(); if (!heldAt || Date.now() - heldAt > 1500) { hold(); if (e.pointerType === 'mouse') heldAt = 0; } });
}
function startPick(id) { picked = new Set([id]); history.pushState({ pick: 1 }, ''); drawPick(); }
function togglePick(id) { picked.has(id) ? picked.delete(id) : picked.add(id); picked.size ? drawPick() : endPick(); }
function endPick() { if (!picked) return; picked = null; drawPick(); if (history.state?.pick) history.back(); }
function drawPick() {
  if (picked) for (const id of picked) if (!scores.get(id) || scores.get(id).deleted) picked.delete(id);
  $('lib').classList.toggle('picking', !!picked); $('pickBar').hidden = !picked;
  for (const d of $('grid').children) {
    const on = !!picked?.has(d.dataset.id); d.classList.toggle('sel', on);
    picked ? d.firstChild.setAttribute('aria-pressed', on) : d.firstChild.removeAttribute('aria-pressed');
  }
  if (!picked) return;
  $('pkN').textContent = `已選 ${picked.size} 份`; $('pkMove').disabled = !picked.size;
  $('pkAll').textContent = shown.length && shown.every(s => picked.has(s.id)) ? '全不選' : '全選';
}
$('pkNo').onclick = endPick;
$('pkAll').onclick = () => { const all = shown.every(s => picked.has(s.id)); shown.forEach(s => all ? picked.delete(s.id) : picked.add(s.id)); drawPick(); };
addEventListener('keydown', e => { if (e.key === 'Escape' && picked && !document.querySelector('dialog[open]')) endPick(); });
$('pkMove').onclick = () => {
  const list = [...picked].map(id => scores.get(id)), n = list.length;
  $('mvHead').textContent = n === 1 ? `把「${list[0].title}」移到` : `把 ${n} 份樂譜移到`; $('mvNew').value = '';
  $('mvList').replaceChildren(...['', ...folderNames()].map(f => {
    const b = el('button'), nm = el('span', 'mvF', f || '不分類'), c = folderColor(f); b.append(nm);
    if (f) nm.insertAdjacentHTML('afterbegin', '<svg aria-hidden="true"><use href="#i-folder"/></svg>');
    if (c) nm.style.setProperty('--fc', c);
    const here = list.every(s => (s.folder || '') === f);
    b.append(el('small', '', here ? '目前在這裡' : f ? live().filter(s => s.folder === f).length + ' 份' : ''));
    b.onclick = () => movePicked(f); return b;
  }));
  $('dMove').showModal();
};
$('mvForm').onsubmit = e => { e.preventDefault(); const n = cleanName($('mvNew').value); n ? movePicked(n) : toast('請填新資料夾的名稱'); };
let naming = 0;
$('pkName').onclick = () => {
  const list = [...picked].map(id => scores.get(id)).filter(s => s.files.length), my = ++naming;
  if (!list.length) return toast('和弦譜是文字，沒有圖可以抓歌名。');
  let left = list.length; const say = () => { $('nmTip').textContent = left ? `正在讀取，還有 ${left} 份。讀到的會先填進來，可以直接修改。` : '讀好了，確認沒問題再按儲存。'; }; say();
  $('nmList').replaceChildren(...list.map(s => {
    const r = el('div', 'itm'), l = el('label'), i = el('input'), sm = el('small', '', '原本：' + s.title); i.value = s.title; i.dataset.id = s.id; i.autocomplete = 'off';
    loadThumb(s).then(u => { if (u) { const im = el('img'); im.alt = ''; im.src = u; r.prepend(im); } }).catch(() => {});
    l.append(sm, i); r.append(l);
    queueTitle(s).then(t => { if (my !== naming) return; if (t && i.value === s.title) i.value = t; else if (!t) sm.textContent = '讀不出歌名，保留原本的'; }, e => { if (my === naming) { sm.textContent = '讀取失敗，保留原本的'; if (left === 1) readFail(e); } })
      .finally(() => { if (my === naming) { left--; say(); } });
    return r;
  }));
  $('dNames').showModal();
};
$('dNames').addEventListener('close', () => { naming++; });
$('nmSave').onclick = async () => {
  let n = 0;
  for (const i of $('nmList').querySelectorAll('input')) { const s = scores.get(i.dataset.id), t = i.value.trim(); if (s && !s.deleted && t && t !== s.title) { s.title = t; await saveScore(s); n++; } }
  $('dNames').close(); endPick(); drawLib(); toast(n ? `已更新 ${n} 份歌名` : '歌名沒有變動');
};
async function movePicked(f) {
  const ids = [...picked]; $('dMove').close();
  if (f) await addFolder(f);
  for (const id of ids) { const s = scores.get(id); if (s && !s.deleted && (s.folder || '') !== f) { s.folder = f; await saveScore(s); } }
  endPick(); drawLib(); toast(f ? `已把 ${ids.length} 份移到「${f}」` : `已把 ${ids.length} 份移到「未分類」`);
}

/* ───────── 資料夾 ───────── */
const COLORS = [['', '不設定'], ['#F0BE6A', '琥珀'], ['#F08A78', '珊瑚'], ['#E890B4', '玫瑰'], ['#B79FEA', '紫'], ['#7FB2EA', '藍'], ['#62C6C2', '青'], ['#8CC97F', '綠']];
let renaming = '', target = '';   // target：正在設定的資料夾
function folderMenu(n) {
  target = n; $('fmName').textContent = n; drawColors(); if (!$('dFMenu').open) $('dFMenu').showModal();
}
function drawColors() {
  const now = folderColor(target);
  $('fmColors').replaceChildren(...COLORS.map(([c, name]) => {
    const b = el('button'); if (c) b.style.setProperty('--c', c);
    b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', c === now); b.setAttribute('aria-label', name); b.title = name;
    b.onclick = async () => {
      await addFolder(target);
      for (const f of folderRecs(target)) { f.color = c; await saveScore(f); }
      drawLib(); drawColors(); $('fmColors').querySelector('[aria-checked=true]').focus();
    };
    return b;
  }));
}
function folderForm(old = '') {
  renaming = old;
  $('foHead').textContent = old ? '資料夾改名' : '新資料夾'; $('foSave').textContent = old ? '儲存' : '建立';
  $('foName').value = old; $('foErr').hidden = true; $('dFolder').showModal(); $('foName').focus();
}
$('folderForm').onsubmit = async e => {
  e.preventDefault();
  const n = cleanName($('foName').value), bad = m => { $('foErr').textContent = m; $('foErr').hidden = false; };
  if (!n) return bad('請填資料夾名稱。');
  if (n !== renaming && folderNames().includes(n)) return bad('已經有同名的資料夾了，換個名稱試試。');
  if (renaming && n !== renaming) {
    for (const s of live()) if (s.folder === renaming) { s.folder = n; await saveScore(s); }
    for (const f of folderRecs(renaming)) { f.title = n; await saveScore(f); }
  }
  await addFolder(n);
  if (!renaming) $('q').value = '';
  if (!renaming || folder === renaming) folder = localStorage.folder = n;
  $('dFolder').close(); drawLib();
  toast(renaming ? '已改名' : '已建立資料夾');
};
$('fbRen').onclick = () => { $('dFMenu').close(); folderForm(target); };
$('fbDel').onclick = () => {
  const n = live().filter(s => s.folder === target).length;
  $('fdMsg').textContent = n ? `「${target}」裡的 ${n} 份樂譜不會被刪掉，會移到「未分類」。` : `「${target}」是空的，不會影響任何樂譜。`;
  $('dFDel').showModal();
};
$('fdYes').onclick = async () => {
  const n = target; $('dFDel').close(); $('dFMenu').close();
  for (const s of live()) if (s.folder === n) { s.folder = ''; await saveScore(s); }
  for (const f of folderRecs(n)) await saveScore({ id: f.id, type: 'folder', deleted: true, files: [], updatedAt: f.updatedAt });
  if (folder === n) folder = localStorage.folder = '*';
  drawLib(); toast('資料夾已刪除');
};
$('fbPut').onclick = () => {
  const all = live().sort((a, b) => collator.compare(a.title, b.title));
  $('dFMenu').close();
  if (!all.length) return $('add').click();
  $('puHead').textContent = `放進「${target}」`;
  $('puList').replaceChildren(...all.map(s => {
    const l = el('label'), c = el('input'); c.type = 'checkbox'; c.value = s.id; c.checked = s.folder === target;
    l.append(c, el('span', '', s.title), el('small', '', s.folder && s.folder !== target ? '在「' + s.folder + '」' : s.artist || '')); return l;
  }));
  $('dPut').showModal();
};
$('puSave').onclick = async () => {
  await addFolder(target);
  for (const c of $('puList').querySelectorAll('input')) {
    const s = scores.get(c.value); if (!s || s.deleted || c.checked === (s.folder === target)) continue;
    s.folder = c.checked ? target : ''; await saveScore(s);
  }
  $('dPut').close(); drawLib(); toast('已整理好');
};

/* ───────── 加入與編輯 ───────── */
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => b.closest('dialog').close());
document.querySelectorAll('dialog').forEach(d => d.addEventListener('close', () => document.body.append($('toast'))));
$('fKey').append(new Option('不填', ''));
['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B', 'Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'].forEach(k => $('fKey').append(new Option(k, k)));
$('add').onclick = () => $('dAdd').showModal();
$('pickFile').onclick = () => $('file').click();
$('file').onchange = () => { const f = [...$('file').files]; $('file').value = ''; if (f.length) { $('dAdd').close(); takeFiles(f); } };
$('pickText').onclick = () => { $('dAdd').close(); showForm({ mode: 'text', text: '', items: [{ title: '' }] }); };

/* 檔名是亂碼時，從樂譜上方讀歌名 */
const isCode = n => { const t = n.replace(/\s+/g, ''); return /^[0-9a-f-]{8,}$/i.test(t) && /\d/.test(t) || /^[\d\W_]+$/.test(t) && !/[\u3400-\u9fff]/.test(t)
  || /^(img|image|images|dsc|pxl|screenshot|scan|photo|received|fbimg|line|linealbum|messageimage|download|unnamed|file|document|untitled|螢幕擷取畫面|螢幕截圖|掃描|下載|圖片|圖像|未命名|分享的樂譜)[\d\W_]*$/i.test(t)
  || /^(?=.*\d)(?=.*[a-z])[\w-]{18,}$/i.test(t); };
async function titleOf(doc) {
  const lib = await import('./title.js');
  const txt = doc.bigText ? await doc.bigText().catch(() => '') : '';
  if (txt) { const t = await lib.tidy(txt); if (lib.looksTitle(t)) return t; }
  const c = await findCrop(doc, 0), src = await doc.draw(0, 1700), w = src.width * c.w, h = Math.min(w * .62, src.height * c.h * .45), out = newCanvas(w, h);
  out.getContext('2d').drawImage(src, src.width * c.x, src.height * c.y, w, h, 0, 0, out.width, out.height);
  return lib.readTitle(out);
}
async function titleFrom(it) { // it：剛選的檔案，或已經存好的樂譜
  const doc = it.blob ? it.type === 'pdf' ? await openPdf(it.blob) : await openImages([it.blob]) : await openDoc(it);
  if (!doc) return '';
  try { return await titleOf(doc); } finally { doc.close(); }
}
let readLine = Promise.resolve(); // 一次讀一份，手機才不會卡
const queueTitle = it => { const p = readLine.then(() => titleFrom(it)); readLine = p.catch(() => {}); return p; };
const readFail = e => { console.warn(e); toast(navigator.onLine ? '辨識沒有成功，請自己輸入歌名。' : '第一次抓歌名需要網路，連上後再試。'); };
async function fillTitle(it, from, asked) {
  const before = it.title, st = formState; it.reading = true; showRead(it);
  try {
    const t = await queueTitle(from); if (formState !== st || !$('dForm').open) return;
    if (t && (asked || it.title === before)) { it.title = t; if (it.inp) it.inp.value = t; }
    else if (!t && asked) toast('這份讀不出歌名，請自己輸入。');
  } catch (e) { if (asked) readFail(e); } finally { it.reading = false; showRead(it); }
}
function autoTitles() { // 檔名看起來是亂碼的，自動去讀
  const st = formState, merge = !$('fMergeRow').hidden && $('fMerge').checked; if (st.mode !== 'files') return;
  const jobs = st.items.filter(i => i.type !== 'chord' && !(merge && i.type === 'image')).map(i => [i, i]);
  if (merge) jobs.unshift([st.merged, st.items.find(i => i.type === 'image')]);
  for (const [it, from] of jobs) if (!it.tried && isCode(it.title)) { it.tried = true; fillTitle(it, from); }
}
function showRead(it) { if (it.btn) { it.btn.disabled = !!it.reading; it.btn.textContent = it.reading ? '讀取中…' : '抓歌名'; } }

const baseName = n => n.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || '未命名';
let formState;

async function takeFiles(files) {
  const items = [], bad = [];
  toast('正在讀取檔案…');
  for (const f of files) {
    try {
      const head = new Uint8Array(await f.slice(0, 1024).arrayBuffer());
      const sig = String.fromCharCode(...head);
      if (sig.includes('%PDF-')) {
        const doc = await openPdf(f);
        items.push({ type: 'pdf', title: baseName(f.name), blob: new Blob([f], { type: 'application/pdf' }), pages: doc.n, thumb: await makeThumb(doc) });
        doc.close();
      } else if (/^text\//.test(f.type) || /\.(txt|cho|pro|chopro)$/i.test(f.name)) {
        items.push({ type: 'chord', title: baseName(f.name), text: await readText(f) });
      } else {
        const b = await shrink(f);
        items.push({ type: 'image', title: baseName(f.name), blob: b, thumb: await makeThumb(await openImages([b])) });
      }
    } catch (e) {
      console.warn(e);
      bad.push(f.name + (e && e.name === 'PasswordException' ? '（PDF 有密碼，請先解除）' : '（格式打不開）'));
    }
  }
  if (bad.length) toast('沒有加入：' + bad.join('、'));
  else $('toast').classList.remove('show');
  if (!items.length) return;
  items.sort((a, b) => collator.compare(a.title, b.title));
  if (items.length === 1 && items[0].type === 'chord') showForm({ mode: 'text', text: items[0].text, items: [{ title: items[0].title }] });
  else showForm({ mode: 'files', items });
}
async function readText(f) {
  const buf = await f.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('big5').decode(buf); }
}
// 手機拍的照片很大，縮到看譜夠清楚的尺寸就好
async function shrink(f) {
  const b = await createImageBitmap(f), m = Math.max(b.width, b.height);
  if (m <= 3000 && f.size < 3e6 && /^image\/(png|jpeg|webp)$/.test(f.type)) { b.close(); return new Blob([f], { type: f.type }); }
  const k = Math.min(1, 3000 / m), c = newCanvas(b.width * k, b.height * k), g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high';
  g.drawImage(b, 0, 0, c.width, c.height); b.close();
  return toBlob(c, .88);
}

function showForm(st) {
  formState = st;
  const s = st.score, imgs = st.items.filter(i => i.type === 'image');
  $('fHead').textContent = s ? '編輯樂譜' : '加入樂譜';
  $('fSave').textContent = s ? '儲存' : '加入';
  $('fSave').disabled = false;
  $('fDel').hidden = !s; $('fErr').hidden = true;
  $('fMergeRow').hidden = imgs.length < 2; $('fMerge').checked = true;
  $('fArtist').value = s?.artist || '';
  $('fFolder').replaceChildren(new Option('不分類', ''), ...folderNames().map(n => new Option(n, 'f:' + n)), new Option('＋ 新資料夾…', 'new'));
  const at = s ? s.folder : folder.startsWith('*') ? '' : folder;
  $('fFolder').value = at ? 'f:' + at : ''; $('fNew').value = ''; $('fNewRow').hidden = true;
  $('fKind').value = s?.kind || (st.mode === 'text' ? '和弦譜' : localStorage.kind || '吉他譜');
  $('fKey').value = s?.key || '';
  $('fTextRow').hidden = st.mode !== 'text'; $('fText').value = st.text || '';
  drawItems();
  $('dForm').showModal();
  autoTitles();
}
function drawItems() {
  const { items } = formState, merge = !$('fMergeRow').hidden && $('fMerge').checked;
  const box = $('fItems'); box.replaceChildren();
  const titled = (it, label, from) => {
    const r = el('div', 'itm');
    if (it.thumb) { const i = el('img'); i.alt = ''; i.src = it.url ||= URL.createObjectURL(it.thumb); r.append(i); }
    const l = el('label', '', label), inp = el('input'); inp.value = it.title; inp.autocomplete = 'off'; inp.className = 'ttl';
    inp.oninput = () => it.title = inp.value; l.append(inp); r.append(l); it.inp = inp;
    if (from) { const b = el('button', 'rd'); b.type = 'button'; b.onclick = () => fillTitle(it, from, true); it.btn = b; showRead(it); r.append(b); }
    box.append(r);
  };
  if (!merge) { items.forEach((it, i) => titled(it, items.length > 1 ? `歌名（第 ${i + 1} 份）` : '歌名', it.blob ? it : formState.score?.files.length ? formState.score : null)); return; }
  const imgs = items.filter(i => i.type === 'image');
  const first = imgs[0]; formState.merged ||= { title: first.title };
  titled(formState.merged, '歌名', first);
  imgs.forEach((it, i) => {
    const r = el('div', 'itm'), im = el('img'); im.alt = ''; im.src = it.url ||= URL.createObjectURL(it.thumb);
    r.append(im, el('span', '', `第 ${i + 1} 頁`));
    if (i) {
      const b = el('button', '', '往前移'); b.type = 'button';
      b.onclick = () => { const a = items.indexOf(it), p = items.indexOf(imgs[i - 1]); [items[a], items[p]] = [items[p], items[a]]; drawItems(); };
      r.append(b);
    }
    box.append(r);
  });
  items.filter(i => i.type !== 'image').forEach(it => titled(it, '另一份的歌名', it.blob ? it : null));
}
$('fMerge').onchange = () => { drawItems(); autoTitles(); };
$('fFolder').onchange = () => { $('fNewRow').hidden = $('fFolder').value !== 'new'; if (!$('fNewRow').hidden) $('fNew').focus(); };
const editForm = s => showForm({ mode: s.type === 'chord' ? 'text' : 'edit', score: s, text: s.text, items: [{ title: s.title }] });

function formError(m) { $('fErr').textContent = m; $('fErr').hidden = false; $('fErr').scrollIntoView({ block: 'nearest' }); $('fSave').disabled = false; }
$('form').onsubmit = async e => {
  e.preventDefault();
  const st = formState, merge = !$('fMergeRow').hidden && $('fMerge').checked;
  const common = { artist: $('fArtist').value.trim(), folder: $('fFolder').value === 'new' ? cleanName($('fNew').value) : $('fFolder').value.slice(2), kind: $('fKind').value, key: $('fKey').value };
  const text = $('fText').value;
  if ([...document.querySelectorAll('.ttl')].some(i => !i.value.trim())) return formError('請填歌名。');
  if ($('fFolder').value === 'new' && !common.folder) return formError('請填新資料夾的名稱。');
  if (st.mode === 'text' && !text.trim()) return formError('請貼上和弦譜內容。');
  $('fSave').disabled = true;
  try {
    if (common.folder) await addFolder(common.folder);
    if (st.score) {
      const s = scores.get(st.score.id);
      Object.assign(s, common, { title: st.items[0].title.trim() }); if (st.mode === 'text') s.text = text;
      await saveScore(s);
      if (cur && cur.s.id === s.id) { setHead(); if (s.type === 'chord') drawSong(); }
      toast('已儲存');
    } else {
      localStorage.kind = common.kind;
      navigator.storage?.persist?.();
      const make = (type, title, extra) => ({ id: uid(), type, title: title.trim(), ...common, files: [], fav: false, transpose: 0, addedAt: Date.now(), ...extra });
      const out = [];
      if (st.mode === 'text') out.push([make('chord', st.items[0].title, { text }), []]);
      else {
        const imgs = st.items.filter(i => i.type === 'image');
        if (merge) out.push([make('image', st.merged.title), imgs]);
        for (const it of st.items) {
          if (it.type === 'image' && merge) continue;
          out.push(it.type === 'chord' ? [make('chord', it.title, { text: it.text }), []] : [make(it.type, it.title), [it]]);
        }
      }
      for (const [s, parts] of out) {
        for (const p of parts) { const id = uid(); await put('blobs', id, p.blob); s.files.push({ id, mime: p.blob.type, size: p.blob.size }); }
        if (parts.length) await put('thumbs', s.id, parts[0].thumb);
        await saveScore(s);
      }
      toast(out.length > 1 ? `已加入 ${out.length} 份樂譜` : '已加入');
    }
    st.items.forEach(i => i.url && URL.revokeObjectURL(i.url));
    $('dForm').close(); drawLib();
  } catch (err) {
    console.error(err);
    formError(err && err.name === 'QuotaExceededError' ? '這台裝置的空間不夠了，請先清出一些空間再試。' : '沒有存成功，請再試一次。');
  }
};
$('fDel').onclick = () => {
  const s = formState.score;
  $('delMsg').textContent = `「${s.title}」會從兩台裝置上移除。` + (s.files.some(f => f.driveId) ? '雲端的檔案會移到雲端硬碟的垃圾桶。' : '這份還沒上傳過，刪除後無法復原。');
  $('dDel').showModal();
};
$('delYes').onclick = async () => {
  const s = scores.get(formState.score.id);
  $('dDel').close(); $('dForm').close();
  for (const f of s.files) await del('blobs', f.id);
  await del('thumbs', s.id);
  await saveScore({ id: s.id, deleted: true, files: s.files.filter(f => f.driveId), updatedAt: s.updatedAt });
  if (cur) history.back();
  drawLib(); toast('已刪除');
};

/* ───────── 看譜：打開就是滿版樂譜，點一下才從底下出現設定 ───────── */
let cur = null, lock = null, seq = 0;
const stage = $('stage'), reader = $('reader');
const vset = (k, v) => { (view[cur.s.id] ||= {})[k] = v; put('kv', 'view', view); };
const vget = (k, d) => view[cur.s.id]?.[k] ?? d;
const isFull = () => document.fullscreenElement === reader;
// 安裝到主畫面後，App 本身就是全螢幕，不必再用瀏覽器的全螢幕功能（那個每次都會跳提示）
const mode = m => matchMedia(`(display-mode: ${m})`).matches;
const appFull = () => mode('fullscreen') && !document.fullscreenElement, installed = () => mode('fullscreen') || mode('standalone');

async function keepAwake() { try { lock = await navigator.wakeLock?.request('screen'); } catch {} }
function goFull() { return reader.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {}); }
async function openReader(id) {
  const s = scores.get(id); if (!s) return;
  cur = { s, page: 0, cache: new Map(), crops: [], doc: null };
  reader.hidden = false; reader.classList.add('clean');
  if (localStorage.fsOn && !appFull()) goFull();
  history.pushState({ reader: 1 }, '');
  document.querySelectorAll('.forFile').forEach(e => e.hidden = s.type === 'chord');
  document.querySelectorAll('.forChord').forEach(e => e.hidden = s.type !== 'chord');
  $('rPages').hidden = true; setHead(); setCtl(); keepAwake();
  opened[id] = Date.now(); put('kv', 'opened', opened);
  const tip = () => { if (!localStorage.tipTap) { localStorage.tipTap = 1; toast('點一下樂譜，底下會出現返回和設定'); } };
  if (s.type === 'chord') { drawSong(); return tip(); }
  stage.replaceChildren(el('div', 'msg', '正在打開樂譜…'));
  const me = cur, fail = t => { stage.replaceChildren(el('div', 'msg', t)); reader.classList.remove('clean'); };
  try {
    const doc = await openDoc(s);
    if (cur !== me) return doc?.close();
    if (!doc) return fail('這份樂譜還沒下載到這台裝置。連上網路後，回列表按雲朵同步。');
    me.doc = doc; me.sizes = await Promise.all(Array.from({ length: doc.n }, (_, i) => doc.size(i)));
    if (cur !== me) return;
    await drawSheet(); tip();
  } catch (e) { console.error(e); if (cur === me) fail('這個檔案打不開，可能已經損壞。可以刪除後重新加入。'); }
}
function closeReader() {
  if (!cur) return;
  cur.doc?.close(); cur = null; seq++; orient(false);
  lock?.release().catch(() => {}); lock = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  reader.hidden = true; stage.replaceChildren(); drawLib();
}
$('rBack').onclick = () => history.back();
addEventListener('popstate', () => { if (picked) { picked = null; drawPick(); } else if (cur) closeReader(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { if (cur) keepAwake(); autoSync(); } });
// 全螢幕時按手機返回鍵，系統只會離開全螢幕；這裡讓它一次就回到列表
let stayOpen = false;
document.addEventListener('fullscreenchange', () => {
  if (!isFull()) locked = false;
  checkBadge(); if (!cur) return;
  setCtl();
  if (!isFull() && !stayOpen && document.visibilityState === 'visible' && !document.querySelector('dialog[open]')) return history.back();
  stayOpen = false; redraw();
});
function setHead() {
  const s = cur.s = scores.get(cur.s.id), k = shiftedKey(s);
  $('rTitle').textContent = s.title; $('rArtist').textContent = [s.artist, k && k + ' 調'].filter(Boolean).join('　');
  $('rFav').classList.toggle('on', !!s.fav); $('rFav').setAttribute('aria-pressed', !!s.fav);
}
function setCtl() {
  const t = cur.s.transpose || 0, n = localStorage.night === '1'; $('tVal').textContent = t > 0 ? '+' + t : t;
  $('night').setAttribute('aria-pressed', n); reader.classList.toggle('night', n);
  $('trim').setAttribute('aria-pressed', vget('trim', true)); $('rFull').setAttribute('aria-pressed', isFull());
  $('fAuto').setAttribute('aria-pressed', !vget('size', 0)); $('rFull').hidden = appFull();
}
$('rFav').onclick = async () => { cur.s = scores.get(cur.s.id); cur.s.fav = !cur.s.fav; await saveScore(cur.s); setHead(); };
$('rMore').onclick = () => editForm(cur.s);
$('rFull').onclick = () => {
  if (isFull()) { localStorage.removeItem('fsOn'); stayOpen = true; document.exitFullscreen(); }
  else { localStorage.fsOn = 1; reader.requestFullscreen ? goFull() : toast('這個瀏覽器不支援全螢幕'); }
};
$('night').onclick = () => { localStorage.night = localStorage.night === '1' ? '' : '1'; setCtl(); };
$('trim').onclick = () => { vset('trim', !vget('trim', true)); setCtl(); redraw(); };
$('turn').onclick = () => { vset('rot', (vget('rot', 0) + 1) % 4); redraw(); };

/* 避開網站代管商放在右下角的標誌：量出它實際佔的範圍，版面往上讓；標誌不在時自動恢復 */
let badge = null, badgeEl = null;
const badgeSize = new ResizeObserver(() => checkBadge());
const badgeAttr = new MutationObserver(() => checkBadge());
function checkBadge() {
  const f = [...document.querySelectorAll('iframe')].find(x => /^nl-|netlify/i.test(x.id) || /\/\.netlify\//.test(x.src));
  if (f !== badgeEl) {
    badgeSize.disconnect(); badgeAttr.disconnect(); badgeEl = f;
    if (f) { badgeSize.observe(f); badgeAttr.observe(f, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] }); }
  }
  const r = f?.getBoundingClientRect();
  const seen = r && !isFull() && r.width > 4 && r.height > 4 && r.top > innerHeight / 2 && r.top < innerHeight && getComputedStyle(f).visibility !== 'hidden';
  const now = seen ? { left: r.left, top: r.top, h: Math.min(140, Math.ceil(innerHeight - r.top)) } : null;
  if (JSON.stringify(now) === JSON.stringify(badge)) return;
  badge = now;
  document.documentElement.style.setProperty('--badge', (now ? now.h : 0) + 'px');
  if (cur) redraw();
}
const badgeAdd = new MutationObserver(() => checkBadge());
badgeAdd.observe(document.documentElement, { childList: true }); badgeAdd.observe(document.body, { childList: true });
addEventListener('resize', () => checkBadge()); addEventListener('load', () => checkBadge());
checkBadge();

/* 圖片與 PDF：裁掉四周空白，放到螢幕能容納的最大尺寸 */
const FULL = { x: 0, y: 0, w: 1, h: 1, bg: '#ffffff' };
async function findCrop(doc, i) {
  const c = await doc.draw(i, 900), g = c.getContext('2d', { willReadFrequently: true }), W = c.width, H = c.height;
  const d = g.getImageData(0, 0, W, H).data, lum = p => d[p] * .3 + d[p + 1] * .59 + d[p + 2] * .11;
  // 紙的顏色：取最外圈的中間值
  const edge = []; for (let x = 0; x < W; x += 4) edge.push(x * 4, ((H - 1) * W + x) * 4); for (let y = 0; y < H; y += 4) edge.push(y * W * 4, (y * W + W - 1) * 4);
  edge.sort((a, b) => lum(a) - lum(b)); const m = edge[edge.length >> 1], paper = lum(m);
  const bg = `rgb(${d[m]},${d[m + 1]},${d[m + 2]})`;
  if (paper < 150) return { ...FULL, bg }; // 深色底的照片不裁
  const rows = new Uint16Array(H), cols = new Uint16Array(W);
  for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p += 4) if (lum(p) < paper - 38) { rows[y]++; cols[x]++; }
  const ends = a => { let s = 0, e = a.length - 1; while (s < e && a[s] < 2) s++; while (e > s && a[e] < 2) e--; return [s, e + 1]; };
  const [t, b] = ends(rows), [l, r] = ends(cols), pad = W * .012;
  if (r - l < W * .1 || b - t < H * .04) return { ...FULL, bg };
  const x0 = Math.max(0, l - pad), y0 = Math.max(0, t - pad), x1 = Math.min(W, r + pad), y1 = Math.min(H, b + pad);
  return { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H, bg };
}
const isWide = () => stage.clientWidth > stage.clientHeight * 1.15;
const perView = () => cur.sizes.length > 1 && isWide() ? 2 : 1;
const redraw = () => { if (!cur) return; if (cur.s.type === 'chord') drawSong(); else if (cur.sizes) drawSheet(); };
function shape(i) { // 裁切、轉向之後的寬高
  const z = cur.sizes[i], c = vget('trim', true) ? cur.crops[i] : { ...FULL, bg: cur.crops[i].bg }, odd = vget('rot', 0) % 2;
  const w = z.w * c.w, h = z.h * c.h; return { c, w: odd ? h : w, h: odd ? w : h };
}
function sheetCanvas(i, w, sh) {
  const rot = vget('rot', 0), key = [i, w, rot, sh.c.w].join(), cache = cur.cache, doc = cur.doc, z = cur.sizes[i];
  if (!cache.has(key)) {
    const p = (async () => {
      const show = (rot % 2 ? w * sh.h / sh.w : w) * Math.min(3, (devicePixelRatio || 1) * 1.3); // 裁切後那塊要有的像素
      const src = await doc.draw(i, Math.min(show / sh.c.w, Math.sqrt(16e6 * z.w / z.h)));
      const cw = src.width * sh.c.w, ch = src.height * sh.c.h, out = newCanvas(rot % 2 ? ch : cw, rot % 2 ? cw : ch), g = out.getContext('2d');
      g.translate(out.width / 2, out.height / 2); g.rotate(rot * Math.PI / 2);
      g.drawImage(src, src.width * sh.c.x, src.height * sh.c.y, cw, ch, -cw / 2, -ch / 2, cw, ch);
      src.width = src.height = 1; return out;
    })();
    p.catch(() => cache.delete(key)); cache.set(key, p);
    if (cache.size > 4) cache.delete(cache.keys().next().value);
  }
  return cache.get(key);
}
// A3 這種橫的譜：全螢幕時請手機、平板自動轉成橫向，才會夠大
let locked = false;
function orient(wide) {
  if (wide === locked || (wide && !isFull() && !installed())) return;
  locked = wide; try { wide ? screen.orientation.lock('landscape').catch(() => {}) : screen.orientation.unlock(); } catch {}
}
async function drawSheet() {
  const me = cur, my = ++seq, n = me.sizes.length, per = perView();
  me.page -= me.page % per;
  const list = [me.page, me.page + 1].slice(0, per).filter(i => i < n);
  for (const i of list) me.crops[i] ||= await findCrop(me.doc, i);
  if (my !== seq || cur !== me) return;
  const sh = list.map(shape), ratio = sh.reduce((a, s) => a + s.w / s.h, 0);
  let inset = 0; const place = () => { const W = stage.clientWidth, H = stage.clientHeight - inset, h = Math.min(H, W / ratio); return { W, H, h, w: h * ratio }; };
  orient(per === 1 && ratio > 1.15);
  let p = place();
  // 樂譜會碰到右下角標誌時，才縮到它上方
  if (badge && (p.W + p.w) / 2 > badge.left && (p.H + p.h) / 2 > badge.top) { inset = badge.h; p = place(); }
  const cs = await Promise.all(list.map((i, k) => sheetCanvas(i, Math.floor(p.h * sh[k].w / sh[k].h), sh[k])));
  if (my !== seq || cur !== me) return;
  cs.forEach((c, k) => { c.style.height = Math.floor(p.h) + 'px'; c.style.width = Math.floor(p.h * sh[k].w / sh[k].h) + 'px'; c.setAttribute('role', 'img'); c.setAttribute('aria-label', me.s.title); });
  const box = el('div', 'full'); box.style.background = sh[0].c.bg; box.style.paddingBottom = inset + 'px'; box.append(...cs); stage.replaceChildren(box); stage.scrollTop = 0;
  $('rPages').hidden = n <= per; $('rPages').textContent = `第 ${list.map(i => i + 1).join('、')} 頁，共 ${n} 頁，左右滑動換頁`;
}
// 多頁的檔案才用得到：左右滑動，或藍牙踏板
function turn(d) {
  if (!cur) return;
  if (cur.s.type === 'chord') return stage.scrollBy({ top: d * stage.clientHeight * .8, behavior: 'smooth' });
  if (!cur.sizes) return;
  const p = cur.page + d * perView(); if (p < 0 || p >= cur.sizes.length) return;
  cur.page = p; drawSheet();
}
const zoomed = () => (visualViewport?.scale || 1) > 1.05;
stage.onclick = () => { if (cur) reader.classList.toggle('clean'); };
let t0;
stage.addEventListener('touchstart', e => { t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
stage.addEventListener('touchend', e => {
  if (!t0 || !cur?.sizes || zoomed()) return;
  const dx = e.changedTouches[0].clientX - t0.x, dy = e.changedTouches[0].clientY - t0.y;
  if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) turn(dx < 0 ? 1 : -1);
}, { passive: true });
addEventListener('keydown', e => {
  if (!cur || document.querySelector('dialog[open]') || /INPUT|BUTTON/.test(e.target.tagName) && /^( |Enter|Arrow)/.test(e.key)) return;
  const d = { PageDown: 1, ArrowRight: 1, ArrowDown: 1, ' ': 1, Enter: 1, PageUp: -1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (d) { e.preventDefault(); turn(d); } else if (e.key === 'Escape') history.back();
});
let rz; addEventListener('resize', () => { if (!cur || zoomed()) return; clearTimeout(rz); rz = setTimeout(redraw, 120); });

/* 和弦譜：自動挑字級和欄數，讓整首歌剛好放進一個畫面 */
function drawSong() {
  const s = cur.s, song = parseSong(s.text), n = s.transpose || 0, k = keyInfo(s, song);
  const flat = useFlats((k.root + n + 120) % 12, k.minor), box = el('div', 'song'), inner = el('div');
  while (song.length && song[song.length - 1].t === 'gap') song.pop();
  for (const l of song) {
    if (l.t === 'gap') inner.append(el('div', 'gap'));
    else if (l.t === 'sec') inner.append(el('div', 'sec', l.x));
    else if (l.t === 'tab') inner.append(el('pre', '', l.rows.join('\n')));
    else {
      const d = el('div', 'ln'), hasC = l.segs.some(x => x.c), hasX = l.segs.some(x => x.x.trim());
      for (const g of l.segs) {
        const sp = el('span', 'sg');
        if (hasC) sp.append(el('b', '', g.c ? (CHORD.test(g.c.replace(/^[|(]+|[|),]+$/g, '')) ? shift(g.c, n, flat) : g.c) : ''));
        if (hasX) sp.append(g.x || '\u00a0');
        d.append(sp);
      }
      inner.append(d);
    }
  }
  seq++;
  box.append(inner); stage.replaceChildren(box); fitSong(box, inner); setCtl(); setHead();
}
function fitSong(box, inner) {
  const own = vget('size', 0), W = stage.clientWidth - 28, H = stage.clientHeight - 20 - (badge ? badge.h : 0), st = inner.style;
  cur.size = own;
  if (!own) {
    box.className = 'song fit'; st.fontSize = '20px'; st.width = 'max-content';
    const natural = inner.getBoundingClientRect().width / 20; // 最長一行是字級的幾倍
    let best = { fs: 0 };
    for (const n of [1, 2, 3]) {
      const gap = 28, max = Math.min(40, (W - gap * (n - 1)) / n / natural);
      if (max <= best.fs) break;
      const fits = fs => { st.fontSize = fs + 'px'; const w = natural * fs + 1; st.width = w * n + gap * (n - 1) + 'px'; st.columns = n; st.columnGap = gap + 'px'; st.height = n > 1 ? H + 'px' : 'auto'; return n > 1 ? inner.scrollWidth <= inner.clientWidth + 2 && inner.scrollHeight <= H + 2 : inner.scrollHeight <= H; };
      let lo = 8, hi = max; if (fits(hi)) lo = hi; else for (let i = 0; i < 9; i++) { const m = (lo + hi) / 2; fits(m) ? lo = m : hi = m; }
      if (lo > best.fs + .3) best = { fs: lo, n, fits };
    }
    if (best.fs >= 12) { best.fits(best.fs); cur.size = best.fs; return; }
    cur.size = 15; // 太長的歌放不進一個畫面，字改成看得清楚的大小
  }
  box.className = 'song'; st.cssText = ''; st.fontSize = cur.size + 'px';
}
const transpose = async d => { cur.s = scores.get(cur.s.id); let t = (cur.s.transpose || 0) + d; if (t > 11 || t < -11) t = 0; cur.s.transpose = t; drawSong(); await saveScore(cur.s); };
$('tDn').onclick = () => transpose(-1); $('tUp').onclick = () => transpose(1);
const fsize = d => { vset('size', Math.min(48, Math.max(10, Math.round(cur.size + d)))); drawSong(); };
$('fDn').onclick = () => fsize(-2); $('fUp').onclick = () => fsize(2); $('fAuto').onclick = () => { vset('size', 0); drawSong(); };

/* ───────── Google 雲端硬碟同步 ───────── */
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3', UP = 'https://www.googleapis.com/upload/drive/v3/files';
let sync = { busy: false, again: false, text: '', err: '' }, syncTimer, tokenClient;
const token = () => { try { const t = JSON.parse(localStorage.gtoken || 'null'); return t && t.exp > Date.now() + 60000 ? t.v : ''; } catch { return ''; } };

if (CLIENT_ID) {
  const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true; document.head.append(s);
}
function login() {
  if (!window.google?.accounts?.oauth2) return toast(navigator.onLine ? 'Google 登入還在載入，過幾秒再按一次。' : '目前沒有網路，連上後再同步。');
  tokenClient ||= google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID, scope: SCOPE,
    callback: async r => {
      if (r.error || !r.access_token) return toast('沒有登入成功，請再試一次。');
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) return toast('需要勾選雲端硬碟的權限，才能存放樂譜。');
      localStorage.gtoken = JSON.stringify({ v: r.access_token, exp: Date.now() + r.expires_in * 1000 });
      drawCloud(); runSync(true);
    },
    error_callback: e => toast(e.type === 'popup_failed_to_open' ? '登入視窗打不開。請改用 Chrome 開這個網址登入一次。' : '登入視窗被關掉了，還沒有同步。')
  });
  tokenClient.requestAccessToken({ prompt: '', login_hint: cloud.email || undefined });
}
async function call(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { ...opt.headers, Authorization: 'Bearer ' + token() } });
  if (r.ok) return r;
  let why = ''; try { const j = await r.json(); why = j.error?.errors?.[0]?.reason || j.error?.status || ''; } catch {}
  if (r.status === 401) localStorage.removeItem('gtoken');
  throw Object.assign(new Error('Drive ' + r.status + ' ' + why), { status: r.status, why });
}
const J = { 'Content-Type': 'application/json' };
const list = async (q, fields) => (await (await call(`${API}/files?${new URLSearchParams({ q, fields: `files(${fields})`, orderBy: 'createdTime', pageSize: 100, spaces: 'drive' })}`)).json()).files;
const role = r => `trashed=false and appProperties has { key='role' and value='${r}' }`;

async function upload(meta, blob, id) {
  const url = UP + (id ? '/' + id : ''), method = id ? 'PATCH' : 'POST';
  const whole = async () => {
    const b = 'jimmy' + uid();
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${blob.type}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return (await call(url + '?uploadType=multipart&fields=id,version', { method, body, headers: { 'Content-Type': 'multipart/related; boundary=' + b } })).json();
  };
  if (blob.size < 4.5e6) return whole();
  const start = await call(url + '?uploadType=resumable&fields=id,version', { method, body: JSON.stringify(meta), headers: { ...J, 'X-Upload-Content-Type': blob.type, 'X-Upload-Content-Length': blob.size } });
  const to = start.headers.get('Location'); if (!to) return whole();
  return (await call(to, { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type } })).json();
}
async function forgetDrive() {
  for (const s of scores.values()) { s.files.forEach(f => delete f.driveId); await put('scores', s.id, s); }
  cloud.folderId = '';
}
async function getFolder() {
  const found = await list(role('folder'), 'id');
  if (found.length) return found[0].id;
  if (cloud.folderId) try { const f = await (await call(`${API}/files/${cloud.folderId}?fields=trashed`)).json(); if (!f.trashed) return cloud.folderId; } catch (e) { if (e.status !== 404) throw e; }
  await forgetDrive();
  const f = await (await call(`${API}/files?fields=id`, { method: 'POST', headers: J, body: JSON.stringify({ name: '吉米的樂譜', mimeType: 'application/vnd.google-apps.folder', appProperties: { role: 'folder' } }) })).json();
  return f.id;
}
// 兩邊都有同一份時，留最後改的那一份；雲端檔案編號則互相補齊
function merge(a, b) {
  if (!a || !b) return structuredClone(a || b);
  const [n, o] = b.updatedAt > a.updatedAt ? [b, a] : [a, b], r = structuredClone(n);
  for (const f of r.files) f.driveId ||= o.files.find(x => x.id === f.id)?.driveId;
  if (r.deleted) for (const f of o.files) if (f.driveId && !r.trashed && !r.files.some(x => x.id === f.id)) r.files.push(f);
  return r;
}
const canon = v => JSON.stringify(v, (k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(e => e[1] !== undefined).sort((p, q) => p[0] < q[0] ? -1 : 1)) : x);

async function pull(folderId) {
  const libs = await list(role('library'), 'id,version'), remote = {};
  for (const l of libs) for (const s of (await (await call(`${API}/files/${l.id}?alt=media`)).json()).scores || []) remote[s.id] = merge(remote[s.id], s);
  for (const id in remote) {
    const had = scores.get(id), m = merge(had, remote[id]);
    if (had && canon(m) === canon(had)) continue;
    if (m.deleted && had && !had.deleted) { for (const f of had.files) await del('blobs', f.id); await del('thumbs', id); }
    await saveScore(m, false);
  }
  return { lib: libs[0], remote };
}
async function runSync(tell) {
  if (sync.busy) { sync.again = true; return; }
  if (!CLIENT_ID || !token() || !navigator.onLine) return drawCloud();
  sync.busy = true; sync.err = ''; const say = t => { sync.text = t; drawCloud(); };
  let fails = 0;
  try {
    say('正在連線');
    const who = (await (await call(`${API}/about?fields=user(emailAddress)`)).json()).user.emailAddress;
    if (cloud.email && cloud.email !== who) await forgetDrive();
    cloud.email = who; cloud.folderId = await getFolder(); await put('kv', 'cloud', cloud);
    let { lib, remote } = await pull(cloud.folderId);
    if (!cur) drawLib();

    const jobs = live().flatMap(s => s.files.filter(f => !f.driveId).map((f, i) => ({ id: s.id, f: f.id, name: s.title + (s.files.length > 1 ? ` ${s.files.indexOf(f) + 1}` : '') + ({ 'application/pdf': '.pdf', 'image/png': '.png', 'image/webp': '.webp' }[f.mime] || '.jpg') })));
    for (const [i, j] of jobs.entries()) {
      say(`正在上傳 ${i + 1}/${jobs.length}`);
      const blob = await get('blobs', j.f); if (!blob) continue;
      const r = await upload({ name: j.name, parents: [cloud.folderId], appProperties: { role: 'score' } }, blob);
      const s = scores.get(j.id), f = s?.files.find(x => x.id === j.f);
      if (f && !s.deleted) { f.driveId = r.id; await saveScore(s, false); }
      else await call(`${API}/files/${r.id}`, { method: 'PATCH', headers: J, body: '{"trashed":true}' }); // 上傳途中被刪掉了
    }
    for (const s of scores.values()) if (s.deleted && s.files.length) {
      for (const f of s.files) if (f.driveId) await call(`${API}/files/${f.driveId}`, { method: 'PATCH', headers: J, body: '{"trashed":true}' }).catch(e => { if (e.status !== 404) throw e; });
      s.files = []; s.trashed = true; await saveScore(s, false);
    }

    say('正在更新目錄');
    let sent;
    for (let n = 0; n < 4; n++) {
      if (lib) { // 寫入前確認另一台沒有剛好也在改
        const v = (await (await call(`${API}/files/${lib.id}?fields=version`)).json()).version;
        if (v !== lib.version) { ({ lib, remote } = await pull(cloud.folderId)); if (n < 3) continue; }
      }
      const mine = [...scores.values()].sort((a, b) => a.id < b.id ? -1 : 1); sent = new Map(mine.map(s => [s.id, s.updatedAt]));
      if (canon(mine) === canon(Object.values(remote).sort((a, b) => a.id < b.id ? -1 : 1))) break;
      const blob = new Blob([JSON.stringify({ app: 'jimmy-stand', scores: mine })], { type: 'application/json' });
      await upload(lib ? { name: '樂譜目錄（請勿刪除）.json' } : { name: '樂譜目錄（請勿刪除）.json', parents: [cloud.folderId], appProperties: { role: 'library' } }, blob, lib?.id);
      break;
    }
    for (const id in dirty) if (sent.get(id) === scores.get(id)?.updatedAt) delete dirty[id];
    await put('kv', 'dirty', dirty);

    const have = new Set(await keys('blobs')), need = live().flatMap(s => s.files.filter(f => f.driveId && !have.has(f.id)));
    for (const [i, f] of need.entries()) {
      say(`正在下載 ${i + 1}/${need.length}`);
      try { const b = await (await call(`${API}/files/${f.driveId}?alt=media`)).blob(); await put('blobs', f.id, new Blob([b], { type: f.mime })); }
      catch (e) { if (e.status !== 404) throw e; fails++; }
    }
    cloud.lastSync = Date.now(); await put('kv', 'cloud', cloud);
    if (fails) sync.err = `有 ${fails} 個檔案在雲端找不到，可能在雲端硬碟裡被刪掉了。`;
    if (tell) toast(sync.err || '兩邊都是最新的了');
  } catch (e) {
    console.error(e);
    sync.err = e.status === 401 ? '' : e.name === 'QuotaExceededError' ? '這台裝置的空間不夠，還有樂譜沒下載。'
      : /storageQuota/.test(e.why) ? '你的 Google 雲端硬碟滿了，清出空間後再同步。'
      : /accessNotConfigured|SERVICE_DISABLED|PERMISSION_DENIED/.test(e.why) ? 'Google Drive API 還沒啟用，請回到設定步驟 2。'
      : e.status ? `Google 沒有接受這次同步（${e.status}），晚點再試一次。` : '網路中斷了，連上後再同步。';
    if (sync.err && tell) toast(sync.err);
  }
  sync.busy = false; sync.text = '';
  if (cur) drawCloud(); else drawLib();
  if ($('dCloud').open) cloudDialog();
  if (sync.again) { sync.again = false; queueSync(); }
}
const autoSync = () => { if (token() && Date.now() - (cloud.lastSync || 0) > 60000) runSync(); };
function queueSync() { drawCloud(); clearTimeout(syncTimer); if (token()) syncTimer = setTimeout(() => runSync(), 3000); }
addEventListener('online', () => { drawCloud(); autoSync(); }); addEventListener('offline', () => drawCloud());

const when = t => { const d = new Date(t), hm = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }); return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`; };
function drawCloud() {
  const n = Object.keys(dirty).length, b = $('cloud');
  const [c, t] = sync.busy ? ['busy', sync.text] : !CLIENT_ID ? ['', '設定雲端'] : sync.err ? ['bad', '同步有問題']
    : n ? ['want', `${n} 項待同步`] : !cloud.lastSync ? ['want', '登入雲端'] : ['ok', when(cloud.lastSync) + ' 已同步'];
  b.className = 'cloud ' + c; $('cloudText').textContent = t;
}
function cloudDialog() {
  const box = $('cloudBody'); box.replaceChildren(); const p = t => box.append(el('p', '', t));
  $('cOut').hidden = !cloud.email; $('cGo').hidden = !CLIENT_ID;
  if (!CLIENT_ID) {
    p('還差一次設定。照著「設定步驟」做完，兩台裝置就能共用同一批樂譜。設定 Google 用戶端時，會需要填這個網址：');
    const a = el('p', '', '已授權的 JavaScript 來源'); a.append(el('code', '', location.origin)); box.append(a);
    p('拿到用戶端 ID 後，貼進 config.js 再重新部署。在那之前，樂譜會先存在這台裝置裡，之後會自動補上傳。');
  } else {
    if (cloud.email) p('帳號：' + cloud.email);
    p(cloud.lastSync ? '上次同步：' + when(cloud.lastSync) : '登入後，樂譜會存到你自己的 Google 雲端硬碟，放在「吉米的樂譜」資料夾。');
    const n = Object.keys(dirty).length; if (n) p(`這台有 ${n} 項更動還沒同步。`);
    if (sync.err) box.append(el('p', 'err', sync.err));
    if (cloud.lastSync && !token()) p('Google 的登入大約一小時會到期，按「同步」會再確認一次帳號。');
    $('cGo').textContent = cloud.email ? '同步' : '用 Google 登入'; $('cGo').disabled = sync.busy;
  }
}
const goSync = () => token() ? runSync(true) : login();
$('cloud').onclick = () => { if (CLIENT_ID && cloud.email && !sync.err && !sync.busy && Object.keys(dirty).length) goSync(); else { cloudDialog(); $('dCloud').showModal(); } };
$('cGo').onclick = () => { $('dCloud').close(); goSync(); };
$('cOut').onclick = async () => {
  const t = token(); if (t) window.google?.accounts?.oauth2?.revoke(t, () => {});
  localStorage.removeItem('gtoken'); cloud = { folderId: cloud.folderId, email: '' }; await put('kv', 'cloud', cloud);
  $('dCloud').close(); drawCloud(); toast('已登出，樂譜仍留在這台裝置');
};

/* ───────── 啟動 ───────── */
async function takeShared() {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  const c = await caches.open('shared'), files = []; let text = null, title = '';
  for (const k of await c.keys()) {
    const r = await c.match(k), name = decodeURIComponent(r.headers.get('x-name') || '');
    if (k.url.endsWith('shared-text')) { text = await r.text(); title = name; }
    else files.push(new File([await r.blob()], name || '分享的樂譜', { type: r.headers.get('content-type') }));
    await c.delete(k);
  }
  if (files.length) takeFiles(files);
  else if (text && /^https?:\/\/\S+$/.test(text.trim())) toast('分享過來的是網址。請先下載樂譜，再把檔案分享過來。');
  else if (text) showForm({ mode: 'text', text, items: [{ title }] });
}
(async () => {
  if (history.state) history.replaceState(null, '');
  try {
    const all = await idb('scores', 'readonly', o => o.getAll()); all.forEach(s => scores.set(s.id, s));
    [opened, view, dirty, cloud] = (await Promise.all(['opened', 'view', 'dirty', 'cloud'].map(k => get('kv', k)))).map(v => v || {});
  } catch (e) { $('empty').hidden = false; $('empty').textContent = '這個瀏覽器不讓網頁存資料。請關掉無痕模式，或改用 Chrome 開啟。'; return; }
  drawLib(); takeShared(); autoSync();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
