const $ = id => document.getElementById(id);
const CLIENT_ID = (window.CLIENT_ID || '').trim();
const uid = () => crypto.randomUUID();
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const collator = new Intl.Collator('zh-Hant-TW', { numeric: true });

let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('toast');
  const top = [...document.querySelectorAll('dialog[open]')].pop() || document.fullscreenElement || document.body;
  top.append(t);
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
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
  if (touched) { s.updatedAt = Math.max(Date.now(), (s.updatedAt || 0) + 1); dirty[s.id] = 1; }
  scores.set(s.id, s); // 先更新畫面用的資料，再慢慢寫進儲存空間
  if (touched) await put('kv', 'dirty', dirty);
  await put('scores', s.id, s);
  if (touched) queueSync();
}
const live = () => [...scores.values()].filter(s => !s.deleted && s.type !== 'folder' && s.type !== 'note' && s.type !== 'set');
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
  return joinDocs(s.files.map((f, i) => [f.id, blobs[i]]), s.pages);
}
// 一份樂譜可以由好幾個檔案組成（PDF、圖片混著放也行），依 order 排成一頁一頁
async function joinDocs(parts, order) {
  const all = [], docs = [];
  for (const [fid, b] of parts) { const d = b.type === 'application/pdf' ? await openPdf(b) : await openImages([b]); docs.push(d); for (let k = 0; k < d.n; k++) all.push({ fid, k, d }); }
  const at = ([fid, k]) => all.find(p => p.fid === fid && p.k === k);
  const list = order ? [...order.map(at).filter(Boolean), ...all.filter(p => !order.some(o => o[0] === p.fid))] : all;
  return {
    n: list.length, refs: list.map(p => [p.fid, p.k]), size: i => list[i].d.size(list[i].k), draw: (i, px) => list[i].d.draw(list[i].k, px),
    bigText: list[0]?.k === 0 ? list[0].d.bigText : null, close() { docs.forEach(d => d.close()); }
  };
}

const toBlob = (c, q) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
async function makeThumb(doc, c) {
  if (!c) return toBlob(await doc.draw(0, 420), .8);
  const src = await doc.draw(0, Math.min(1600, 420 / c.w)), out = newCanvas(src.width * c.w, src.height * c.h); out.getContext('2d').drawImage(src, -src.width * c.x, -src.height * c.y);
  return toBlob(out, .8);
}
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
  const look = s.crops?.[0] || s.pages ? JSON.stringify([s.pages?.[0], s.crops?.[0]]) : ''; // 第一頁換了或重新裁過，封面要重做
  const tag = s.id + (s.type === 'chord' ? '@' + s.updatedAt : look);
  if (thumbUrl.has(tag)) return thumbUrl.get(tag);
  let b = s.type === 'chord' ? await chordThumb(s.text) : await get('thumbs', s.id);
  if (b && s.type !== 'chord') b = (b.tag || '') === look ? b.blob || b : null;
  if (!b) {
    const doc = await openDoc(s).catch(() => null);
    if (!doc) return null;
    try { b = await makeThumb(doc, s.crops?.[0]); } finally { doc.close(); }
    await put('thumbs', s.id, look ? { tag: look, blob: b } : b);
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
  const n = s.type === 'chord' || s.chords ? s.transpose || 0 : 0, k = keyInfo(s, []);
  return shift(s.key, n, useFlats((k.root + n + 120) % 12, k.minor));
}

/* ───────── 列表畫面 ───────── */
let folder = localStorage.folder || '*', shown = [];
$('sort').value = localStorage.sort || 'added';
function drawLib() {
  const all = live();
  const names = folderNames();
  const tabs = [['*', '全部', all.length]];
  if (all.some(s => s.fav)) tabs.push(['*fav', '最愛', all.filter(s => s.fav).length]);
  names.forEach(n => tabs.push([n, n, all.filter(s => s.folder === n).length]));
  const loose = all.filter(s => !s.folder).length;
  if (names.length && loose) tabs.push(['*none', '未分類', loose]);
  const sets = allSets(), set = folder.startsWith('*set:') ? setBy(folder.slice(5)) : null, q0 = $('q').value.trim();
  if (!set && folder !== '*sets' && !tabs.some(t => t[0] === folder)) folder = folder.startsWith('*set:') ? '*sets' : '*';
  $('folders').replaceChildren(...tabs.map(([id, n, c]) => {
    const b = el('button', '', n); b.append(el('small', '', c));
    if (id === folder) b.setAttribute('aria-current', 'true');
    b.onclick = () => goTab(id);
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
  const inSet = set && !q0, atSets = folder === '*sets' && !q0; if (!folder.startsWith('*set')) localStorage.libFolder = folder;
  drawTabs();
  $('lib').classList.toggle('atSets', atSets); $('lib').classList.toggle('inSet', !!inSet);
  $('setHead').hidden = !inSet; $('stName').textContent = inSet ? set.title : '';
  $('addText').textContent = atSets ? '新的敬拜歌曲' : inSet ? '加歌' : '加入樂譜';
  $('grid').classList.toggle('sets', atSets);
  if (atSets) {
    shown = []; $('grid').classList.remove('list'); $('grid').replaceChildren(...sets.map(setRow)); drawPick(); $('empty').hidden = sets.length > 0;
    $('empty').replaceChildren(el('b', '', '還沒有敬拜歌曲'), el('span', '', '按「新的敬拜歌曲」，選好日期，再把要唱的歌放進來。歌還是會留在原本的資料夾。')); return drawCloud();
  }
  const list = inSet ? songsOf(set) : all.filter(s => (q || folder === '*' || (folder === '*fav' ? s.fav : folder === '*none' ? !s.folder : s.folder === folder))
    && (!q || [s.title, s.artist, s.folder, s.kind].join(' ').toLowerCase().includes(q)));
  const pin = !q && folder !== '*' && folder !== '*fav'; // 在資料夾裡，最愛的排最上面
  if (!inSet) list.sort((a, b) => (pin && !!b.fav - !!a.fav) || (by === 'title' ? collator.compare(a.title, b.title)
    : by === 'artist' ? collator.compare(a.artist || '\uffff', b.artist || '\uffff') || collator.compare(a.title, b.title)
    : by === 'added' ? b.addedAt - a.addedAt
    : (opened[b.id] || 0) - (opened[a.id] || 0) || b.addedAt - a.addedAt));
  $('grid').classList.toggle('list', isList()); $('lookIc').setAttribute('href', isList() ? '#i-grid' : '#i-list');
  $('look').title = isList() ? '改看圖片' : '只看名稱'; $('look').setAttribute('aria-label', $('look').title);
  shown = list; $('grid').replaceChildren(...list.map((s, i) => inSet ? card(s, i + 1, set.id) : card(s))); drawPick();
  const e = $('empty'); e.hidden = list.length > 0;
  if (!list.length) {
    if (inSet) e.replaceChildren(el('b', '', '這次還沒有歌'), el('span', '', '按「加歌」，從現有的樂譜裡挑。'));
    else if (inF) e.replaceChildren(el('b', '', '這個資料夾還是空的'), el('span', '', all.length ? '按資料夾旁邊的三條線，選「放入樂譜」，把已經有的樂譜搬進來。' : '按「加入樂譜」，新的樂譜會直接放進這裡。'));
    else e.replaceChildren(el('b', '', all.length ? '這裡沒有符合的樂譜' : '還沒有樂譜'),
      el('span', '', all.length ? '換個關鍵字，或選別的資料夾看看。' : '按「加入樂譜」，放上第一首想練的歌。'));
  }
  drawCloud();
}
const isList = () => localStorage.look === 'list';
$('look').onclick = () => { localStorage.look = isList() ? '' : 'list'; drawLib(); };
function card(s, no, setId) {
  const d = el('div', 'sc'); d.dataset.id = s.id; const o = el('button', 'open'), sh = el('span', 'sheet');
  const k = shiftedKey(s), names = isList();
  if (!names) loadThumb(s).then(u => {
    if (u) { const i = el('img'); i.alt = ''; i.src = u; sh.prepend(i); }
    else sh.prepend(el('em', '', s.files.length && !s.files.every(f => f.driveId) ? '等另一台裝置上傳' : '按雲朵同步後就能看'));
  }).catch(() => sh.prepend(el('em', '', '無法預覽')));
  const fc = folderColor(s.folder); if (fc) { const sp = el('span', 'spine'); sp.style.setProperty('--fc', fc); (names ? o : sh).append(sp); }
  if (k && !names) sh.append(el('span', 'keyTag', k));
  const nm = el('span', 'nm', s.title); if (no) nm.prepend(el('span', 'no', no));
  if (names) { o.append(nm); if (s.artist) o.append(el('span', 'by', s.artist)); if (k) o.append(el('span', 'k', k)); }
  else o.append(sh, nm, el('span', 'by', s.artist || s.kind));
  o.onclick = () => { if (heldAt && Date.now() - heldAt < 700) { heldAt = 0; return; } if (picked) return togglePick(s.id); if ($('q').value.trim()) keepSearch(); openReader(s.id, setId); };
  holdable(o, s.id);
  const m = el('button', 'more'); m.setAttribute('aria-label', '編輯「' + s.title + '」');
  m.innerHTML = '<svg><use href="#i-more"/></svg>'; m.onclick = () => editForm(s);
  const f = el('button', 'fv'); f.setAttribute('aria-pressed', !!s.fav); f.setAttribute('aria-label', (s.fav ? '取消最愛「' : '加到最愛「') + s.title + '」');
  f.innerHTML = '<svg><use href="#i-star"/></svg>';
  f.onclick = async () => { const x = scores.get(s.id); x.fav = !x.fav; await saveScore(x); drawLib(); toast(!x.fav ? '已取消最愛' : x.folder ? `已加到最愛，會排在「${x.folder}」最上面` : '已加到最愛', 2000); };
  d.append(o, f, m); return d;
}
/* 搜尋紀錄：按搜尋鍵或點開結果時才記下來，只留在這台裝置 */
let searches = (() => { try { return JSON.parse(localStorage.searches) || []; } catch { return []; } })();
const saveSearches = () => { localStorage.searches = JSON.stringify(searches); drawSearches(); };
function keepSearch() { const q = $('q').value.trim(); if (!q) return; searches = [q, ...searches.filter(x => x.toLowerCase() !== q.toLowerCase())].slice(0, 12); saveSearches(); }
function drawSearches() {
  $('qClear').hidden = !$('q').value;
  $('qHist').hidden = document.activeElement !== $('q') || !!$('q').value.trim() || !searches.length || !!picked;
  if ($('qHist').hidden) return;
  $('qList').replaceChildren(...searches.map(t => {
    const r = el('div', 'qr'), g = el('button'), x = el('button'); g.innerHTML = '<svg aria-hidden="true"><use href="#i-clock"/></svg>'; g.append(el('span', '', t));
    g.onclick = () => { $('q').value = t; keepSearch(); $('q').blur(); drawLib(); drawSearches(); };
    x.innerHTML = '<svg><use href="#i-x"/></svg>'; x.setAttribute('aria-label', '刪除「' + t + '」'); x.onclick = () => { searches = searches.filter(y => y !== t); saveSearches(); };
    r.append(g, x); return r;
  }));
}
$('qHist').addEventListener('mousedown', e => e.preventDefault()); // 點紀錄時，搜尋欄不要先失去焦點
$('qWipe').onclick = () => { searches = []; saveSearches(); };
$('qClear').onclick = () => { $('q').value = ''; drawLib(); $('q').focus(); drawSearches(); };
$('q').onfocus = drawSearches; $('q').onblur = drawSearches;
$('q').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { keepSearch(); $('q').blur(); } };
$('q').oninput = () => { drawLib(); drawSearches(); };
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
  const here = setBy(folder.slice(5)) && !$('q').value.trim(); $('pkOut').hidden = !here; $('pkName').hidden = !!here;
  $('pkN').textContent = `已選 ${picked.size} 份`; $('pkMove').disabled = !picked.size;
  $('pkAll').textContent = shown.length && shown.every(s => picked.has(s.id)) ? '全不選' : '全選';
}
$('pkNo').onclick = endPick;
$('pkAll').onclick = () => { const all = shown.every(s => picked.has(s.id)); shown.forEach(s => all ? picked.delete(s.id) : picked.add(s.id)); drawPick(); };
addEventListener('keydown', e => { if (e.key === 'Escape' && picked && !document.querySelector('dialog[open]')) endPick(); });
$('pkMove').onclick = () => {
  const list = [...picked].map(id => scores.get(id)), n = list.length;
  $('mvHead').textContent = n === 1 ? `把「${list[0].title}」放到` : `把 ${n} 份樂譜放到`; $('mvNew').value = '';
  const nb = el('button'); nb.append(el('span', 'mvF', '＋ 新的敬拜歌曲')); nb.onclick = () => { const ids = [...picked]; $('dMove').close(); setForm(null, ids); };
  $('mvSets').replaceChildren(...allSets().map(st => {
    const b = el('button'), have = list.every(s => st.songs.includes(s.id)); b.append(el('span', 'mvF', st.title), el('small', '', have ? '已經在裡面' : songsOf(st).length + ' 首'));
    b.onclick = async () => { const ids = [...picked]; $('dMove').close(); const k = await addToSet(st.id, ids); endPick(); drawLib(); toast(k ? `已把 ${k} 首加入「${st.title}」` : '這些歌已經在裡面了'); }; return b;
  }), nb);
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

/* ───────── 敬拜歌曲 ─────────
   每一次敬拜是一份歌單，只記歌的編號和順序，所以同一首歌可以同時在很多次裡，也還留在原本的資料夾。 */
const setBy = id => { const s = scores.get(id); return s && s.type === 'set' && !s.deleted ? s : null; };
const allSets = () => [...scores.values()].filter(s => s.type === 'set' && !s.deleted).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.addedAt - a.addedAt);
const songsOf = st => st.songs.map(id => scores.get(id)).filter(s => s && !s.deleted);
const curSet = () => setBy(folder.slice(5));
/* 底下的主選單：樂譜、敬拜歌曲、調音器 */
let tuning = false, tuner = null;
function drawTabs() {
  const now = tuning ? 'tuner' : folder.startsWith('*set') ? 'sets' : 'lib';
  document.querySelectorAll('[data-tab]').forEach(b => b.dataset.tab === now ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  $('lib').classList.toggle('atTuner', tuning); $('tuner').hidden = !tuning;
}
async function openTuner() {
  if (tuning) return; tuning = true; $('q').value = ''; $('q').blur(); if (!history.state?.tuner) history.pushState({ tuner: 1 }, ''); drawLib(); scrollTo(0, 0);
  try { tuner ||= (await import('./tuner.js')).makeTuner($('tuner'), { el, toast, awake: on => { if (on) keepAwake(); else { lock?.release().catch(() => {}); lock = null; } } }); if (tuning) tuner.show(); }
  catch (e) { console.error(e); $('tuner').textContent = '調音器沒有載入成功，連上網路後重新打開 App。'; }
}
function leaveTuner() { if (!tuning) return; tuning = false; tuner?.hide(); }
document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
  const t = b.dataset.tab; if (t === 'tuner') return openTuner();
  const was = tuning; leaveTuner(); if (was && history.state?.tuner) history.back();
  folder = localStorage.folder = t === 'sets' ? '*sets' : localStorage.libFolder || '*'; $('q').value = ''; drawLib(); drawSearches(); scrollTo(0, 0);
});
function goTab(id) {
  folder = localStorage.folder = id; if (id.startsWith('*set')) $('q').value = '';
  drawLib(); scrollTo(0, 0); if (picked) return;
  if (id.startsWith('*set:')) { if (!history.state?.set) history.pushState({ set: 1 }, ''); } else if (history.state?.set) history.back();
}
async function addToSet(id, ids) {
  const st = setBy(id), more = ids.filter(x => !st.songs.includes(x)); if (!more.length) return 0;
  st.songs = [...st.songs.filter(x => scores.get(x) && !scores.get(x).deleted), ...more]; await saveScore(st); return more.length;
}
function setRow(st) {
  const d = el('div', 'st'), g = el('button', 'go'), m = el('button', 'ic'), songs = songsOf(st);
  g.append(el('b', '', st.title), el('span', '', songs.length ? `${songs.length} 首：` + songs.map(s => s.title).join('、') : '還沒有歌'));
  g.onclick = () => goTab('*set:' + st.id);
  m.innerHTML = '<svg><use href="#i-lines"/></svg>'; m.setAttribute('aria-label', '「' + st.title + '」的設定'); m.onclick = () => setMenu(st.id);
  d.append(g, m); return d;
}
$('stBack').onclick = () => goTab('*sets'); $('stMenu').onclick = () => setMenu(curSet().id);
// 新增、改名、複製都用同一張表單；沒自己改過名稱時，名稱會跟著日期走
let setJob = null;
const setName = d => d ? d.replace(/-/g, '/') + '敬拜歌曲' : '敬拜歌曲';
const today = () => { const d = new Date(); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
function setForm(st, songs) { // st：要修改的那一次；songs：建立時先放進去的歌
  setJob = { st, songs, auto: !st || st.title === setName(st.date) };
  $('seHead').textContent = st ? '改日期或名稱' : '新的敬拜歌曲'; $('seGo').textContent = st ? '儲存' : '建立'; $('seErr').hidden = true;
  $('seDate').value = st ? st.date || '' : today(); $('seName').value = st ? st.title : setName(today()); $('dSet').showModal();
}
$('seDate').oninput = () => { if (setJob.auto) $('seName').value = setName($('seDate').value); };
$('seName').oninput = () => { setJob.auto = false; };
$('setForm').onsubmit = async e => {
  e.preventDefault(); const title = $('seName').value.trim(), date = $('seDate').value, { st, songs } = setJob, bad = t => { $('seErr').textContent = t; $('seErr').hidden = false; };
  if (!title) return bad('請填名稱。');
  if (allSets().some(s => s.title === title && s.id !== st?.id)) return bad('已經有同名的了，可以在後面加上「早堂」或「晚堂」區分。');
  $('dSet').close();
  if (st) { const s = setBy(st.id); Object.assign(s, { title, date }); await saveScore(s); drawLib(); return toast('已儲存'); }
  const s = { id: uid(), type: 'set', title, date, songs: songs || [], files: [], addedAt: Date.now() }; await saveScore(s);
  if (picked) { endPick(); drawLib(); return toast(`已把 ${s.songs.length} 首加入「${title}」`); }
  goTab('*set:' + s.id); toast('已建立');
};
let menuSet = '';
function setMenu(id) { menuSet = id; $('smName').textContent = setBy(id).title; $('smOrder').disabled = songsOf(setBy(id)).length < 1; $('dSetMenu').showModal(); }
$('smAdd').onclick = () => { $('dSetMenu').close(); chooseSongs(menuSet); };
$('smRen').onclick = () => { $('dSetMenu').close(); setForm(setBy(menuSet)); };
$('smCopy').onclick = () => { $('dSetMenu').close(); setForm(null, songsOf(setBy(menuSet)).map(s => s.id)); };
$('smDel').onclick = () => { $('sdMsg').textContent = `「${setBy(menuSet).title}」會被刪掉，裡面的樂譜都還在，不受影響。`; $('dSetDel').showModal(); };
$('sdYes').onclick = async () => {
  const s = setBy(menuSet); $('dSetDel').close(); $('dSetMenu').close();
  await saveScore({ id: s.id, type: 'set', deleted: true, files: [], updatedAt: s.updatedAt });
  folder === '*set:' + s.id ? goTab('*sets') : drawLib(); toast('已刪除');
};
let choice = null;
function chooseSongs(id) {
  const st = setBy(id); choice = { id, songs: songsOf(st).map(s => s.id) }; $('sgHead').textContent = `加歌到「${st.title}」`; $('sgQ').value = ''; drawChoice(); $('dSongs').showModal();
}
function drawChoice() {
  const q = $('sgQ').value.trim().toLowerCase(), list = live().filter(s => !q || [s.title, s.artist, s.folder].join(' ').toLowerCase().includes(q)).sort((a, b) => collator.compare(a.title, b.title));
  $('sgSave').textContent = `儲存 ${choice.songs.length} 首`;
  $('sgList').replaceChildren(...list.map(s => {
    const l = el('label'), c = el('input'); c.type = 'checkbox'; c.checked = choice.songs.includes(s.id);
    c.onchange = () => { choice.songs = c.checked ? [...choice.songs, s.id] : choice.songs.filter(x => x !== s.id); $('sgSave').textContent = `儲存 ${choice.songs.length} 首`; };
    l.append(c, el('span', '', s.title), el('small', '', s.folder || s.artist || '')); return l;
  }));
  if (!list.length) $('sgList').append(el('p', 'tip', q ? '找不到這首歌。' : '還沒有樂譜，先按「匯入新的」。'));
}
$('sgQ').oninput = drawChoice;
$('sgSave').onclick = async () => { const st = setBy(choice.id); st.songs = choice.songs; await saveScore(st); $('dSongs').close(); drawLib(); toast('已儲存'); };
$('sgNew').onclick = async () => { const st = setBy(choice.id); st.songs = choice.songs; await saveScore(st); $('dSongs').close(); if (curSet()?.id !== st.id) goTab('*set:' + st.id); $('dAdd').showModal(); };
let order = [];
$('smOrder').onclick = () => { $('dSetMenu').close(); order = songsOf(setBy(menuSet)); drawOrder(); $('dOrder').showModal(); };
function drawOrder(focus) {
  $('orList').replaceChildren(...order.map((s, i) => {
    const r = el('div', 'or'), t = el('span'), up = el('button', '', '↑'), dn = el('button', '', '↓'), x = el('button', 'danger', '移出'); t.append(el('b', 'no', i + 1), s.title);
    up.disabled = !i; dn.disabled = i === order.length - 1; up.setAttribute('aria-label', '往前'); dn.setAttribute('aria-label', '往後');
    const mv = d => { [order[i], order[i + d]] = [order[i + d], order[i]]; drawOrder(); $('orList').children[i + d].children[d < 0 ? 1 : 2].focus(); };
    up.onclick = () => mv(-1); dn.onclick = () => mv(1); x.onclick = () => { order.splice(i, 1); drawOrder(); };
    r.append(t, up, dn, x); return r;
  }));
}
$('orSave').onclick = async () => { const st = setBy(menuSet); st.songs = order.map(s => s.id); await saveScore(st); $('dOrder').close(); drawLib(); toast('已儲存'); };
$('pkOut').onclick = async () => { const st = curSet(), n = picked.size; st.songs = st.songs.filter(x => !picked.has(x)); await saveScore(st); endPick(); drawLib(); toast(`已移出 ${n} 首，樂譜還在原本的資料夾`); };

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
$('add').onclick = () => folder === '*sets' && !$('q').value.trim() ? setForm() : curSet() && !$('q').value.trim() ? chooseSongs(curSet().id) : $('dAdd').showModal();
/* 進度視窗：讓人知道還在跑，也可以中途取消 */
let prog = null;
function showProg(head, delay = 0) {
  prog?.close(); const me = { stop: false };
  const open = () => { if (prog === me && !$('dProg').open) $('dProg').showModal(); };
  me.wait = (t, name = '') => { $('prBar').classList.add('wait'); $('prBar').removeAttribute('aria-valuenow'); $('prText').textContent = t; $('prName').textContent = name; };
  me.set = (i, n, name = '') => { // 正在處理第 i 個（從 0 起算），共 n 個
    $('prBar').classList.toggle('wait', n < 2); $('prBar').firstChild.style.transform = n < 2 ? '' : `scaleX(${(i + .15) / n})`; $('prBar').setAttribute('aria-valuenow', Math.round(i / n * 100));
    $('prText').textContent = n < 2 ? '正在處理…' : `第 ${i + 1} 個，共 ${n} 個`; $('prName').textContent = name; return new Promise(r => setTimeout(r, 20)); // 讓畫面有空更新
  };
  me.close = () => { if (prog !== me) return; prog = null; if ($('dProg').open) $('dProg').close(); };
  prog = me; $('prHead').textContent = head; $('prStop').hidden = false; delay ? setTimeout(open, delay) : open(); return me;
}
function stopProg() { const p = prog; if (!p) return; p.stop = true; p.onstop?.(); p.close(); }
$('prStop').onclick = stopProg; $('dProg').addEventListener('cancel', e => { e.preventDefault(); if (!$('prStop').hidden) stopProg(); });
// 選完檔案後，手機可能要一點時間把檔案準備好（例如從雲端抓下來），這段也要有畫面
let waiting = null, dropped = false;
function openPicker(input) { waiting = input; dropped = false; input.value = ''; input.click(); }
function backFromPicker() {
  if (!waiting || document.visibilityState !== 'visible') return;
  setTimeout(() => { if (!waiting || prog) return; const p = showProg('匯入樂譜'); p.wait('正在等手機把檔案準備好…'); p.onstop = () => { waiting = null; dropped = true; }; }, 600);
}
addEventListener('focus', backFromPicker); document.addEventListener('visibilitychange', backFromPicker);
for (const i of ['file', 'pgFile']) $(i).addEventListener('cancel', () => { waiting = null; prog?.close(); });
function pickedFiles(input) { const f = [...input.files]; waiting = null; input.value = ''; if (dropped) { dropped = false; return []; } prog?.close(); return f; }
$('pickFile').onclick = () => openPicker($('file'));
$('file').onchange = () => { const f = pickedFiles($('file')); if (f.length) { $('dAdd').close(); takeFiles(f); } };
$('pickText').onclick = () => { $('dAdd').close(); showForm({ mode: 'text', text: '', items: [{ title: '' }] }); };

/* 檔名是亂碼時，從樂譜上方讀歌名 */
const isCode = n => { const t = n.replace(/\s+/g, ''); return /^[0-9a-f-]{8,}$/i.test(t) && /\d/.test(t) || /^[\d\W_]+$/.test(t) && !/[\u3400-\u9fff]/.test(t)
  || /^(img|image|images|dsc|pxl|screenshot|scan|photo|received|fbimg|line|linealbum|messageimage|download|unnamed|file|document|untitled|螢幕擷取畫面|螢幕截圖|掃描|下載|圖片|圖像|未命名|分享的樂譜)[\d\W_]*$/i.test(t)
  || /^(?=.*\d)(?=.*[a-z])[\w-]{18,}$/i.test(t); };
async function titleOf(doc) {
  const lib = await import('./title.js');
  const txt = doc.bigText ? await doc.bigText().catch(() => '') : '';
  if (txt) { const t = lib.shorten(await lib.tidy(txt)); if (lib.looksTitle(t)) return t; }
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
  const before = it.title, st = formState; it.reading = true; showRead(it); st.left = (st.left || 0) + 1; st.jobs = (st.jobs || 0) + 1; showLeft(st);
  try {
    const t = await queueTitle(from); if (formState !== st || !$('dForm').open) return;
    if (t && (asked || it.title === before)) { it.title = t; if (it.inp) it.inp.value = t; }
    else if (!t && asked) toast('這份讀不出歌名，請自己輸入。');
  } catch (e) { if (asked) readFail(e); } finally { it.reading = false; showRead(it); st.left--; if (!st.left) { st.jobs = 0; localStorage.ocr = 1; } showLeft(st); }
}
function showLeft(st) { // 正在讀歌名的進度
  if (formState !== st) return; $('fProg').hidden = !st.left; if (!st.left) return;
  $('fProg').textContent = (st.jobs > 1 ? `正在讀歌名，第 ${st.jobs - st.left + 1} 份，共 ${st.jobs} 份。` : '正在讀歌名…') + (localStorage.ocr ? '' : '第一次要下載辨識資料，會久一點。');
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
  const pr = showProg('匯入樂譜'); let at = 0;
  for (const f of files) {
    await pr.set(at++, files.length, f.name); if (pr.stop) return toast('已取消匯入');
    try {
      const head = new Uint8Array(await f.slice(0, 1024).arrayBuffer());
      const sig = String.fromCharCode(...head);
      if (sig.includes('%PDF-')) {
        const doc = await openPdf(f);
        items.push({ type: 'pdf', title: baseName(f.name), blob: new Blob([f], { type: 'application/pdf' }), count: doc.n, thumb: await makeThumb(doc) });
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
  if (pr.stop) return toast('已取消匯入');
  pr.close();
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
  $('fHead').textContent = s ? '編輯樂譜' : '加入樂譜'; $('fProg').hidden = true;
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
  $('fTools').hidden = !s?.files.length;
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
    const l = el('label', '', label + (it.count > 1 ? `（共 ${it.count} 頁）` : '')), inp = el('input'); inp.value = it.title; inp.autocomplete = 'off'; inp.className = 'ttl';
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
      const total = out.reduce((a, o) => a + o[1].length, 0), pr = showProg('存進這台裝置', 250); let at = 0; $('prStop').hidden = true;
      for (const [s, parts] of out) {
        for (const p of parts) { await pr.set(at++, total, s.title); const id = uid(); await put('blobs', id, p.blob); s.files.push({ id, mime: p.blob.type, size: p.blob.size }); }
        if (parts.length) await put('thumbs', s.id, parts[0].thumb);
        await saveScore(s);
      }
      pr.close();
      if (curSet()) await addToSet(curSet().id, out.map(o => o[0].id)); // 在某次敬拜裡新增的，順便放進去
      toast(out.length > 1 ? `已加入 ${out.length} 份樂譜` : '已加入');
    }
    st.items.forEach(i => i.url && URL.revokeObjectURL(i.url));
    $('dForm').close(); drawLib();
  } catch (err) {
    console.error(err); prog?.close();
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
  const nt = scores.get('note:' + s.id); if (nt && !nt.deleted) await saveScore({ id: nt.id, type: 'note', deleted: true, files: [], updatedAt: nt.updatedAt });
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
async function openReader(id, set, hop) { // set：從哪一次敬拜打開的；hop：從上一首直接換過來
  const s = scores.get(id); if (!s) return;
  if (hop) { cur.doc?.close(); seq++; stage.style.background = ''; }
  cur = { s, set, page: 0, cache: new Map(), scans: [], doc: null };
  if (!hop) {
    reader.hidden = false; reader.classList.add('clean'); reader.classList.remove('tight');
    if (localStorage.fsOn && !appFull()) goFull();
    history.pushState({ reader: 1 }, '');
  }
  document.querySelectorAll('.forFile').forEach(e => e.hidden = s.type === 'chord');
  document.querySelectorAll('.forChord').forEach(e => e.hidden = s.type !== 'chord');
  const st = setBy(set), songs = st ? songsOf(st) : [], at = songs.indexOf(s); $('rSet').hidden = songs.length < 2;
  $('sNo').textContent = `第 ${at + 1} 首，共 ${songs.length} 首`; $('sPrev').disabled = at <= 0; $('sNext').disabled = at === songs.length - 1;
  if (hop) toast(`${at + 1}　${s.title}`, 1300);
  $('rPages').hidden = true; setHead(); setCtl(); keepAwake();
  opened[id] = Date.now(); put('kv', 'opened', opened);
  const tip = () => { if (!localStorage.tipTap) { localStorage.tipTap = 1; toast('點一下樂譜，底下會出現設定'); } };
  if (s.type === 'chord') { drawSong(); return tip(); }
  if (!hop) stage.replaceChildren(el('div', 'msg', '正在打開樂譜…'));
  const me = cur, fail = t => { me.failed = true; stage.replaceChildren(el('div', 'msg', t)); reader.classList.remove('clean'); };
  try {
    const doc = await openDoc(s);
    if (cur !== me) return doc?.close();
    if (!doc) return fail('這份樂譜還沒下載到這台裝置。連上網路後，回列表按雲朵同步。');
    me.doc = doc; me.sizes = await Promise.all(Array.from({ length: doc.n }, (_, i) => doc.size(i)));
    if (cur !== me) return;
    await drawSheet(); if (cur !== me) return;
    if (me.pages.length > perView() && !hop) toast(`共 ${me.pages.length} 頁，左右滑動換頁`, 1800); else tip();
  } catch (e) { console.error(e); if (cur === me) fail('這個檔案打不開，可能已經損壞。可以刪除後重新加入。'); }
}
function closeReader() {
  if (!cur) return;
  endNotes(true); endCrop(true); endCheck(true);
  cur.doc?.close(); cur = null; seq++; orient(false);
  lock?.release().catch(() => {}); lock = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  reader.hidden = true; stage.replaceChildren(); drawLib();
}
$('rBack').onclick = () => history.back();
addEventListener('popstate', () => { if (picked) { picked = null; drawPick(); } else if (noting) endNotes(); else if (cropping) endCrop(); else if (checking) endCheck(); else if (cur) closeReader(); else if (tuning && !history.state?.tuner) { leaveTuner(); drawLib(); } else if (!tuning && folder.startsWith('*set:') && !history.state?.set) goTab('*sets'); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { saveNotes(); if (tuning) tuner?.hide(); } else if (tuning) tuner?.show();
  if (document.visibilityState === 'visible') { if (cur) keepAwake(); autoSync(); } });
// 全螢幕時按手機返回鍵，系統只會離開全螢幕；這裡讓它一次就回到列表
let stayOpen = false;
document.addEventListener('fullscreenchange', () => {
  if (!isFull()) locked = false;
  checkBadge(); if (!cur) return;
  setCtl();
  if (!isFull() && !stayOpen && document.visibilityState === 'visible' && !document.querySelector('dialog[open]')) return history.back();
  stayOpen = false; redraw();
});
// 返回鍵會壓到樂譜內容時，平常先藏起來，點一下畫面才出現
function checkBack(boxes) {
  const b = $('rBack'), r = b.offsetLeft + b.offsetWidth + 4, d = b.offsetTop + b.offsetHeight + 4;
  reader.classList.toggle('tight', boxes.some(x => x.x < r && x.y < d));
}
function setHead() {
  const s = cur.s = scores.get(cur.s.id), k = shiftedKey(s);
  $('rTitle').textContent = s.title; $('rArtist').textContent = [s.artist, k && k + ' 調'].filter(Boolean).join('　');
  $('rFav').classList.toggle('on', !!s.fav); $('rFav').setAttribute('aria-pressed', !!s.fav);
}
function setCtl() {
  const t = cur.s.transpose || 0, n = localStorage.night === '1', key = songKey(cur.s, t); $('tVal').replaceChildren(key || '和弦', ...(t ? [el('small', '', t > 0 ? '+' + t : t)] : []));
  $('tCheck').hidden = !cur.s.chords;
  $('night').setAttribute('aria-pressed', n); reader.classList.toggle('night', n);
  $('trim').setAttribute('aria-pressed', vget('trim', true)); $('a3').setAttribute('aria-pressed', !!cur.s.a3);
  $('inkShow').hidden = !marksOf(cur.s.id).length; $('inkShow').textContent = vget('ink', true) ? '隱藏筆記' : '顯示筆記'; $('rFull').setAttribute('aria-pressed', isFull());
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
$('a3').onclick = async () => {
  cur.s = scores.get(cur.s.id); cur.s.a3 = !cur.s.a3; cur.page = 0; setCtl();
  await saveScore(cur.s); await drawSheet();
  if (cur?.s.a3) toast(perView() > 1 ? '已拆成兩頁，直拿時一次看一頁' : '已拆成兩頁，左右滑動換頁');
};
$('rPrev').onclick = () => turn(-1); $('rNext').onclick = () => turn(1);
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
async function scanPage(doc, i) { // 縮小讀一遍，記下哪裡有墨、紙是什麼顏色
  const c = await doc.draw(i, 1100), g = c.getContext('2d', { willReadFrequently: true }), W = c.width, H = c.height;
  const d = g.getImageData(0, 0, W, H).data, lum = p => d[p] * .3 + d[p + 1] * .59 + d[p + 2] * .11;
  // 紙的顏色：整頁裡最常出現的顏色（只看邊緣的話，會被橫幅廣告騙到）
  const bins = new Uint32Array(4096), bin = p => (d[p] >> 4) << 8 | (d[p + 1] >> 4) << 4 | d[p + 2] >> 4; for (let p = 0; p < d.length; p += 12) bins[bin(p)]++;
  const top = bins.indexOf(Math.max(...bins)), sum = [0, 0, 0, 0]; for (let p = 0; p < d.length; p += 12) if (bin(p) === top) { sum[0] += d[p]; sum[1] += d[p + 1]; sum[2] += d[p + 2]; sum[3]++; }
  const [R, G, B] = sum.map(v => Math.round(v / sum[3])), paper = R * .3 + G * .59 + B * .11, ink = new Uint8Array(W * H);
  for (let k = 0; k < W * H; k++) if (lum(k * 4) < paper - 38) ink[k] = 1;
  return { W, H, ink, bg: `rgb(${R},${G},${B})`, photo: paper < 150 }; // 深色底的照片不裁
}
function trimTo(sc, r) { // 在 r 這塊範圍裡，把四周空白裁掉
  const { W, H, ink } = sc, X0 = Math.round(r.x * W), Y0 = Math.round(r.y * H), w = Math.round(r.w * W), h = Math.round(r.h * H), keep = { ...r, bg: sc.bg };
  if (sc.photo) return keep;
  const rows = new Uint16Array(h), cols = new Uint16Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink[(Y0 + y) * W + X0 + x]) { rows[y]++; cols[x]++; }
  const ends = a => { let s = 0, e = a.length - 1; while (s < e && a[s] < 2) s++; while (e > s && a[e] < 2) e--; return [s, e + 1]; };
  const [t, b] = ends(rows), [l, q] = ends(cols), pad = w * .012;
  if (q - l < w * .1 || b - t < h * .04) return keep;
  const x0 = Math.max(0, l - pad), y0 = Math.max(0, t - pad), x1 = Math.min(w, q + pad), y1 = Math.min(h, b + pad);
  return { x: (X0 + x0) / W, y: (Y0 + y0) / H, w: (x1 - x0) / W, h: (y1 - y0) / H, bg: sc.bg };
}
const findCrop = async (doc, i) => trimTo(await scanPage(doc, i), FULL);
// A3：找中間最空的地方切成兩半（不一定剛好在正中央）
function halves(sc, z, rot) {
  const wide = rot % 2 ? z.h > z.w : z.w > z.h, across = wide !== !!(rot % 2); // across：在原圖上是左右切還是上下切
  const N = across ? sc.W : sc.H, M = across ? sc.H : sc.W, cnt = new Uint32Array(N);
  for (let n = 0; n < N; n++) for (let m = 0; m < M; m++) cnt[n] += sc.ink[across ? m * sc.W + n : n * sc.W + m];
  let best = { len: 0, mid: N / 2 }, from = Math.floor(N * .4), to = Math.ceil(N * .6), low = Infinity;
  for (let n = from; n <= to; n++) low = Math.min(low, cnt[n]);
  for (let n = from, run = 0; n <= to + 1; n++) {
    if (n <= to && cnt[n] <= low + 1) { run++; continue; }
    const mid = n - run / 2; if (run > best.len || (run === best.len && run && Math.abs(mid - N / 2) < Math.abs(best.mid - N / 2))) best = { len: run, mid }; run = 0;
  }
  const k = best.mid / N, one = across ? { x: 0, y: 0, w: k, h: 1 } : { x: 0, y: 0, w: 1, h: k }, two = across ? { x: k, y: 0, w: 1 - k, h: 1 } : { x: 0, y: k, w: 1, h: 1 - k };
  // 轉向之後，原圖的哪一半才是第一頁
  const flip = rot === 2 || (rot === 1 && !across) || (rot === 3 && across);
  return flip ? [two, one] : [one, two];
}
const isWide = () => stage.clientWidth > stage.clientHeight * 1.15;
const perView = () => cur.pages.length > 1 && isWide() && !cropping && !checking ? 2 : 1;
const redraw = () => { if (!cur) return; if (cur.s.type === 'chord') drawSong(); else if (cur.sizes) drawSheet(); };
function listPages() { // 一頁一頁列出來；開了 A3，橫的那張變成兩頁
  const Z = cur.sizes, odd = vget('rot', 0) % 2, wide = z => odd ? z.h > z.w : z.w > z.h, some = Z.some(wide);
  return Z.flatMap((z, i) => cur.s.a3 && (wide(z) || !some) ? [{ i, half: 0 }, { i, half: 1 }] : [{ i, half: null }]);
}
async function readyPage(pg) { // 要顯示時才算這一頁的範圍，頁數多也不用等
  const me = cur, { i, half } = pg, sc = me.scans[i] ||= await scanPage(me.doc, i); if (cur !== me) return null;
  const r = half == null ? FULL : halves(sc, me.sizes[i], vget('rot', 0))[half], full = { ...r, bg: sc.bg };
  if (cropping) return { i, r, half, c: full };
  if (!vget('trim', true)) return growForInk({ i, r, half, c: full });
  const mine = me.s.crops?.[cropKey(pg)];
  return growForInk({ i, r, half, keep: mine, c: mine ? { ...mine, bg: sc.bg } : trimTo(sc, r) });
}
function shape(pg) {
  const { i, c } = pg; // 裁切、轉向之後的寬高
  const z = cur.sizes[i], odd = vget('rot', 0) % 2, w = z.w * c.w, h = z.h * c.h;
  return { pg, i, c, w: odd ? h : w, h: odd ? w : h };
}
function sheetCanvas(sh, w) {
  const i = sh.i, rot = vget('rot', 0), q = noting ? 1.8 : 1, s = cur.s, up = !checking && s.chords?.[i]?.c.length ? s.transpose || 0 : 0, key = [i, w, rot, q, up && up + '@' + s.updatedAt, sh.c.x, sh.c.y, sh.c.w, sh.c.h, JSON.stringify(sh.pg.keep || 0)].join(), cache = cur.cache, doc = cur.doc, z = cur.sizes[i];
  if (!cache.has(key)) {
    const p = (async () => {
      const show = (rot % 2 ? w * sh.h / sh.w : w) * Math.min(3, (devicePixelRatio || 1) * 1.3) * q; // 裁切後那塊要有的像素
      let src = await doc.draw(i, Math.min(show / sh.c.w, Math.sqrt(16e6 * z.w / z.h)));
      if (up) src = paintChords(src, s, i, up);
      const cw = src.width * sh.c.w, ch = src.height * sh.c.h, out = newCanvas(rot % 2 ? ch : cw, rot % 2 ? cw : ch), g = out.getContext('2d');
      g.fillStyle = sh.c.bg; g.fillRect(0, 0, out.width, out.height);
      g.translate(out.width / 2, out.height / 2); g.rotate(rot * Math.PI / 2);
      const kp = sh.pg.keep; if (kp) { g.beginPath(); g.rect((kp.x - sh.c.x) * src.width - cw / 2, (kp.y - sh.c.y) * src.height - ch / 2, kp.w * src.width, kp.h * src.height); g.clip(); } // 框外的部分不畫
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
  const me = cur, my = ++seq, pages = listPages();
  me.pages = pages; const n = pages.length, per = perView();
  me.page = Math.min(me.page, n - 1); me.page -= me.page % per;
  const list = [me.page, me.page + 1].slice(0, per).filter(i => i < n);
  const got = []; for (const i of list) { got.push(await readyPage(pages[i])); if (my !== seq || cur !== me) return; }
  const sh = got.map(shape), ratio = sh.reduce((a, s) => a + s.w / s.h, 0);
  const side = cropping ? 30 : 0; // 框範圍時四周留一點空，手指才抓得到邊
  let inset = 0; const place = () => { const W = stage.clientWidth - side * 2, H = stage.clientHeight - inset - side, h = Math.min(H, W / ratio); return { W, H, h, w: h * ratio }; };
  if (!cropping) orient(per === 1 && ratio > 1.15 && !me.s.a3);
  let p = place();
  // 樂譜會碰到右下角標誌時，才縮到它上方
  if (noting || cropping || checking) { inset = $(noting ? 'noteBar' : cropping ? 'cropBar' : 'checkBar').offsetHeight + side / 2; p = place(); }
  else if (badge && (p.W + p.w) / 2 > badge.left && (p.H + p.h) / 2 > badge.top) { inset = badge.h; p = place(); }
  const cs = await Promise.all(sh.map(x => sheetCanvas(x, Math.floor(p.h * x.w / x.h))));
  if (my !== seq || cur !== me) return;
  cs.forEach((c, k) => { c.style.height = Math.floor(p.h) + 'px'; c.style.width = Math.floor(p.h * sh[k].w / sh[k].h) + 'px'; c.setAttribute('role', 'img'); c.setAttribute('aria-label', me.s.title); });
  // 頁面在畫面上的位置，筆記要對準它
  const ws = sh.map(x => Math.floor(p.h * x.w / x.h)), hh = Math.floor(p.h); let left = side + (p.W - ws.reduce((a, b) => a + b, 0)) / 2;
  me.views = sh.map((x, k) => { const v = { sh: x, x: left, y: side + (p.H - hh) / 2, w: ws[k], h: hh }; left += ws[k]; return v; });
  checkBack(me.views);
  const box = el('div', 'full'); box.style.background = stage.style.background = sh[0].c.bg; box.style.padding = `${side}px ${side}px ${inset}px`; box.append(...cs);
  me.ink = me.liveInk = null;
  if (noting || (showInk() && marksOf(me.s.id).length)) { box.append(me.ink = inkCanvas(p.W, stage.clientHeight)); if (noting) box.append(me.liveInk = inkCanvas(p.W, stage.clientHeight)); }
  stage.replaceChildren(box); stage.scrollTop = 0; paintInk();
  if (cropping) return showCrop();
  if (checking) return showCheck();
  if (noting) { setZoom(noting.z); $('nPages').hidden = n <= per; $('nNo').textContent = `第 ${list.map(i => i + 1).join('、')} 頁`; $('nPrev').disabled = me.page === 0; $('nNext').disabled = me.page + per >= n; }
  $('rPages').hidden = n <= per; $('rNo').textContent = `第 ${list.map(i => i + 1).join('、')} 頁，共 ${n} 頁`;
  $('rPrev').disabled = me.page === 0; $('rNext').disabled = me.page + per >= n;
  if (per > 1) return;
  for (const i of [me.page + 1, me.page - 1]) if (pages[i]) { // 先畫好隔壁頁，滑過去才不會等
    const nb = await readyPage(pages[i]).catch(() => null); if (!nb || my !== seq || cur !== me) return;
    const x = shape(nb), q = Math.min(stage.clientHeight - inset, stage.clientWidth * x.h / x.w); sheetCanvas(x, Math.floor(q * x.w / x.h)).catch(() => {});
  }
}
// 多頁的檔案才用得到：左右滑動，或藍牙踏板
function turn(d) {
  if (!cur) return;
  if (cur.s.type === 'chord') {
    const room = d > 0 ? stage.scrollHeight - stage.clientHeight - stage.scrollTop : stage.scrollTop;
    return room > 8 ? stage.scrollBy({ top: d * stage.clientHeight * .8, behavior: 'smooth' }) : nextSong(d);
  }
  if (!cur.pages) return cur.failed ? nextSong(d) : undefined;
  const p = cur.page + d * perView(); if (p < 0 || p >= cur.pages.length) return nextSong(d);
  if (noting) { dropStroke(); noting.z = { s: 1, x: 0, y: 0 }; }
  cur.page = p; drawSheet();
  if (!noting && !cropping && !checking) toast(`${p + 1} / ${cur.pages.length}`, 900);
}
function nextSong(d) { // 從敬拜歌曲打開時，翻到底就接下一首
  const st = setBy(cur.set); if (!st || noting || cropping || checking) return; const list = songsOf(st), to = list[list.findIndex(s => s.id === cur.s.id) + d];
  if (list.length < 2) return; if (!to || !list.some(s => s.id === cur.s.id)) return toast(d > 0 ? '最後一首了' : '這是第一首', 1300);
  openReader(to.id, cur.set, true);
}
$('sPrev').onclick = () => nextSong(-1); $('sNext').onclick = () => nextSong(1);
const zoomed = () => (visualViewport?.scale || 1) > 1.05;
stage.onclick = e => { if (checking) return addChordAt(e); if (cur && !noting && !cropping) reader.classList.toggle('clean'); };
let t0;
stage.addEventListener('touchstart', e => { t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
stage.addEventListener('touchend', e => {
  if (!t0 || !cur || noting || cropping || zoomed()) return;
  const dx = e.changedTouches[0].clientX - t0.x, dy = e.changedTouches[0].clientY - t0.y;
  if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) cur.s.type === 'chord' ? nextSong(dx < 0 ? 1 : -1) : turn(dx < 0 ? 1 : -1);
}, { passive: true });
addEventListener('keydown', e => {
  if (!cur || document.querySelector('dialog[open]') || /INPUT|BUTTON/.test(e.target.tagName) && /^( |Enter|Arrow)/.test(e.key)) return;
  if (cropping || checking) { if (e.key === 'Escape') history.back(); return; }
  if (noting) { if ((e.ctrlKey || e.metaKey) && /^[zy]$/i.test(e.key)) { e.preventDefault(); step(/y/i.test(e.key) || e.shiftKey ? 1 : -1); } else if (e.key === 'Escape') history.back(); return; }
  const d = { PageDown: 1, ArrowRight: 1, ArrowDown: 1, ' ': 1, Enter: 1, PageUp: -1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (d) { e.preventDefault(); turn(d); } else if (e.key === 'Escape') history.back();
});
let rz; addEventListener('resize', () => { if (!cur || zoomed()) return; clearTimeout(rz); rz = setTimeout(redraw, 120); });

/* ───────── 手寫筆記 ─────────
   筆畫用「原始那一頁」的座標存（頁寬 = 5000），所以裁白邊、轉向、拆 A3、換裝置，位置都不會跑掉。 */
const U = 5000, NOTE_FONT = '"LXGW WenKai TC","Noto Sans TC",sans-serif';
const PEN = ['#D6332A', '#1F5FBF', '#1E8A4C', '#E07A00', '#1C2A32'], HI = ['#FFD400', '#7BE36B', '#FF8AC4', '#6EC8FF', '#FFA64D'];
const SIZES = { pen: [1.6, 2.8, 5], hi: [9, 15, 24], text: [15, 21, 30] };
let noting = null;
const marksOf = id => { const r = scores.get('note:' + id); return r && !r.deleted ? r.marks || [] : []; };
const showInk = () => !cropping && (!!noting || vget('ink', true));
const curMarks = () => noting ? noting.live || noting.hist[noting.at] : marksOf(cur.s.id);

const unpacked = new WeakMap();
function points(m) { // 筆畫存成差值，用的時候再還原
  let a = unpacked.get(m); if (a) return a;
  a = []; let x = 0, y = 0; for (let k = 0; k < m.p.length; k += 2) { x += m.p[k]; y += m.p[k + 1]; a.push([x, y]); }
  unpacked.set(m, a); return a;
}
function thin(a, tol) { // 拿掉多餘的點，檔案比較小
  if (a.length < 3) return a;
  const keep = new Uint8Array(a.length), st = [[0, a.length - 1]]; keep[0] = keep[a.length - 1] = 1;
  while (st.length) {
    const [s, e] = st.pop(); let far = 0, at = 0;
    for (let k = s + 1; k < e; k++) { const d = segDist(a[k], a[s], a[e]); if (d > far) { far = d; at = k; } }
    if (far > tol) { keep[at] = 1; st.push([s, at], [at, e]); }
  }
  return a.filter((_, k) => keep[k]);
}
function segDist([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function pack(a) { let x = 0, y = 0; return a.flatMap(p => { const X = Math.round(p[0]), Y = Math.round(p[1]), d = [X - x, Y - y]; x = X; y = Y; return d; }); }
const ruler = document.createElement('canvas').getContext('2d');
function markBox(m) {
  if (m.t !== 't') { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const [x, y] of points(m)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } const h = m.w / 2; return [x0 - h, y0 - h, x1 + h, y1 + h]; }
  ruler.font = `100px ${NOTE_FONT}`; const ls = m.s.split('\n'), w = Math.max(...ls.map(l => ruler.measureText(l).width)) * m.w / 100, h = ls.length * m.w * 1.3, [x, y] = m.p;
  return [[x, y, x + w, y + h], [x, y - w, x + h, y], [x - w, y - h, x, y], [x - h, y, x, y + w]][m.r || 0];
}
function drawMark(g, m) {
  g.save();
  if (m.t === 't') {
    g.translate(m.p[0], m.p[1]); g.rotate(-(m.r || 0) * Math.PI / 2); g.fillStyle = m.c; g.font = `700 ${m.w}px ${NOTE_FONT}`; g.textBaseline = 'middle';
    m.s.split('\n').forEach((l, k) => g.fillText(l, 0, (k + .5) * m.w * 1.3));
  } else {
    const a = points(m); g.strokeStyle = m.c; g.lineWidth = m.w; g.lineCap = g.lineJoin = 'round'; if (m.t === 'h') g.globalAlpha = .45;
    g.beginPath(); g.moveTo(a[0][0], a[0][1]);
    if (a.length < 3) g.lineTo(a[a.length - 1][0] + .1, a[a.length - 1][1]);
    else { for (let k = 1; k < a.length - 1; k++) g.quadraticCurveTo(a[k][0], a[k][1], (a[k][0] + a[k + 1][0]) / 2, (a[k][1] + a[k + 1][1]) / 2); g.lineTo(a[a.length - 1][0], a[a.length - 1][1]); }
    g.stroke();
  }
  g.restore();
}
// 這一筆屬於畫面上的哪一頁（A3 拆開時，左右兩半分開算）
function owns(pg, m) {
  if (m.i !== pg.i) return false; if (pg.half == null) return true; if (m.h != null) return m.h === pg.half;
  const [x0, y0, x1, y1] = markBox(m), z = cur.sizes[pg.i], x = (x0 + x1) / 2 / U, y = (y0 + y1) / 2 / U * z.w / z.h, r = pg.r;
  return r.w < 1 ? (r.x > 0 ? x >= r.x : x < r.w) : (r.y > 0 ? y >= r.y : y < r.h);
}
function growForInk(pg) { // 寫在樂譜外面空白處的筆記，也要留在畫面裡
  if (!showInk()) return pg;
  const z = cur.sizes[pg.i], c = pg.c; let x0 = c.x, y0 = c.y, x1 = c.x + c.w, y1 = c.y + c.h, k = z.w / z.h;
  for (const m of curMarks()) if (owns(pg, m)) { const b = markBox(m); x0 = Math.min(x0, b[0] / U); x1 = Math.max(x1, b[2] / U); y0 = Math.min(y0, b[1] / U * k); y1 = Math.max(y1, b[3] / U * k); }
  pg.c = { ...c, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; return pg;
}
function pageMatrix(v) { // 筆記座標 → 畫面座標
  const { c, i } = v.sh, z = cur.sizes[i], rot = vget('rot', 0), k = (rot % 2 ? v.h : v.w) / (c.w * z.w);
  return new DOMMatrix().translate(v.x + v.w / 2, v.y + v.h / 2).rotate(rot * 90).scale(k).translate(-(c.x + c.w / 2) * z.w, -(c.y + c.h / 2) * z.h).scale(z.w / U);
}
function inkCanvas(W, H) {
  const k = Math.min((devicePixelRatio || 1) * (noting ? 1.6 : 1.1), Math.sqrt(9e6 / (W * H))), c = newCanvas(W * k, H * k);
  c.className = 'ink'; c.style.width = W + 'px'; c.style.height = H + 'px'; c.k = k; return c;
}
function paintInk() {
  const c = cur.ink; if (!c) return; const g = c.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height);
  for (const v of cur.views) {
    const m = new DOMMatrix().scale(c.k).multiply(pageMatrix(v));
    g.setTransform(m); for (const s of curMarks()) if (owns(v.sh.pg, s)) drawMark(g, s);
  }
}

/* 寫筆記的模式 */
const prefs = (() => { try { return JSON.parse(localStorage.notePrefs) || {}; } catch { return {}; } })();
prefs.color ||= { pen: 0, hi: 0, text: 0 }; prefs.size ||= { pen: 1, hi: 1, text: 1 }; prefs.tool ||= 'pen';
async function startNotes() {
  if (!cur?.pages) return toast('樂譜還沒打開，等一下再試');
  noting = { hist: [marksOf(cur.s.id)], at: 0, z: { s: 1, x: 0, y: 0 }, ptr: new Map(), sawPen: false };
  if (prefs.tool === 'erase') prefs.tool = 'pen';
  vset('ink', true); history.pushState({ note: 1 }, ''); reader.classList.add('noting', 'clean'); $('noteBar').hidden = false; noteUI();
  await drawSheet();
  if (!localStorage.tipNote) { localStorage.tipNote = 1; toast('一指寫字，兩指放大或移動'); }
}
function endNotes(closing) {
  if (!noting) return; saveNotes(); noting = null;
  reader.classList.remove('noting'); $('noteBar').hidden = true; if (!closing) { setCtl(); redraw(); }
}
let noteTimer;
function saveNotes() {
  clearTimeout(noteTimer); if (!noting || !cur) return;
  const marks = noting.hist[noting.at], id = 'note:' + cur.s.id; if (marks === marksOf(cur.s.id) || (!marks.length && !scores.has(id))) return;
  saveScore({ id, type: 'note', title: '', marks, files: [], updatedAt: scores.get(id)?.updatedAt });
}
function commit(marks) {
  const n = noting; n.hist = n.hist.slice(Math.max(0, n.at - 80), n.at + 1); n.hist.push(marks); n.at = n.hist.length - 1; n.live = null;
  paintInk(); noteUI(); clearTimeout(noteTimer); noteTimer = setTimeout(saveNotes, 1000);
}
function step(d) { const n = noting, at = n.at + d; if (at < 0 || at >= n.hist.length) return; n.at = at; paintInk(); noteUI(); clearTimeout(noteTimer); noteTimer = setTimeout(saveNotes, 1000); }
addEventListener('pagehide', saveNotes);
function noteUI() {
  const t = prefs.tool, n = noting; localStorage.notePrefs = JSON.stringify(prefs);
  document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === t));
  $('nUndo').disabled = n.at === 0; $('nRedo').disabled = n.at === n.hist.length - 1;
  const er = t === 'erase'; $('nClear').hidden = !er; $('nColors').hidden = $('nSize').hidden = er; $('nClear').disabled = !n.hist[n.at].length;
  if (er) return;
  const pal = t === 'hi' ? HI : PEN, names = t === 'hi' ? ['黃', '綠', '粉紅', '藍', '橘'] : ['紅', '藍', '綠', '橘', '黑'];
  $('nColors').replaceChildren(...pal.map((c, k) => {
    const b = el('button'); b.style.setProperty('--c', c); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', k === prefs.color[t]); b.setAttribute('aria-label', names[k]);
    b.onclick = () => { prefs.color[t] = k; noteUI(); }; return b;
  }));
  $('nSize').firstChild.style.setProperty('--d', [8, 14, 21][prefs.size[t]] + 'px'); $('nSize').setAttribute('aria-label', '粗細：' + ['細', '中', '粗'][prefs.size[t]]);
}
document.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => { prefs.tool = b.dataset.tool; noteUI(); });
$('nSize').onclick = () => { const t = prefs.tool; prefs.size[t] = (prefs.size[t] + 1) % 3; noteUI(); };
$('nUndo').onclick = () => step(-1); $('nRedo').onclick = () => step(1);
$('nClear').onclick = () => { commit(noting.hist[noting.at].filter(m => !cur.views.some(v => owns(v.sh.pg, m)))); toast('已清除這一頁的筆記，按復原可以救回來'); };
$('nDone').onclick = () => history.back();
$('nPrev').onclick = () => turn(-1); $('nNext').onclick = () => turn(1);
$('note').onclick = startNotes;
$('inkShow').onclick = () => { vset('ink', !vget('ink', true)); setCtl(); redraw(); };
$('fNote').onclick = async () => { const s = formState.score; $('dForm').close(); if (!cur) await openReader(s.id); startNotes(); };

function setZoom(z) {
  const W = stage.clientWidth, H = stage.clientHeight; z.s = Math.min(6, Math.max(1, z.s));
  z.x = Math.min(0, Math.max(W * (1 - z.s), z.x)); z.y = Math.min(0, Math.max(H * (1 - z.s), z.y)); noting.z = z;
  const f = stage.firstChild; if (f) f.style.transform = z.s === 1 ? '' : `translate(${z.x}px,${z.y}px) scale(${z.s})`;
}
const local = e => { const r = stage.getBoundingClientRect(), z = noting.z; return new DOMPoint((e.clientX - r.left - z.x) / z.s, (e.clientY - r.top - z.y) / z.s); };
function pageAt(p) { return cur.views.reduce((a, v) => { const d = Math.max(v.x - p.x, p.x - v.x - v.w, 0); return !a || d < a.d ? { v, d } : a; }, null).v; }
function liveStroke(st, from) { // 只補畫新的一小段，寫起來才跟手
  const g = cur.liveInk.getContext('2d'), a = st.a; g.setTransform(new DOMMatrix().scale(cur.liveInk.k).multiply(st.M));
  g.strokeStyle = st.c; g.lineWidth = st.w; g.lineCap = g.lineJoin = 'round'; g.beginPath(); const s = Math.max(0, from - 1); g.moveTo(...a[s]); if (a.length === 1) g.lineTo(a[0][0] + .1, a[0][1]); for (let k = s + 1; k < a.length; k++) g.lineTo(...a[k]); g.stroke();
}
function clearLive() { const c = cur?.liveInk; if (c) { const g = c.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height); } }
function dropStroke() { const had = noting.live; noting.st = noting.live = null; clearLive(); if (had) paintInk(); }
const hitText = (v, q) => curMarks().findLast(m => m.t === 't' && owns(v.sh.pg, m) && (b => q[0] >= b[0] - 40 && q[0] <= b[2] + 40 && q[1] >= b[1] - 40 && q[1] <= b[3] + 40)(markBox(m)));
function rub(st, q) {
  const base = noting.live || noting.hist[noting.at], left = base.filter(m => {
    if (!owns(st.v.sh.pg, m)) return true;
    if (m.t === 't') { const b = markBox(m); return !(q[0] > b[0] - st.r && q[0] < b[2] + st.r && q[1] > b[1] - st.r && q[1] < b[3] + st.r); }
    const a = points(m), r = st.r + m.w / 2; if (a.length === 1) return Math.hypot(q[0] - a[0][0], q[1] - a[0][1]) > r;
    for (let k = 1; k < a.length; k++) if (segDist(q, a[k - 1], a[k]) < r || segDist(a[k], st.last || q, q) < r) return false; return true;
  });
  st.last = q; if (left.length !== base.length) { noting.live = left; paintInk(); }
}
stage.addEventListener('pointerdown', e => {
  if (!noting || !cur.views || e.button > 0) return; e.preventDefault(); const n = noting; if (e.pointerType === 'pen') n.sawPen = true;
  n.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' }); try { stage.setPointerCapture(e.pointerId); } catch {}
  const fingers = [...n.ptr.values()].filter(p => p.touch);
  if (e.pointerType === 'touch' && fingers.length >= 2) { // 兩指：放大、移動
    if (n.st?.touch !== false) dropStroke(); if (n.st) return;
    const [a, b] = fingers; n.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: { ...n.z } }; n.pan = null; return;
  }
  if (n.st) return;
  if (e.pointerType === 'touch' && n.sawPen) { n.pan = { x: e.clientX, y: e.clientY, z: { ...n.z } }; return; } // 用觸控筆時，手掌和手指不會畫到
  const p = local(e), v = pageAt(p), M = pageMatrix(v), inv = M.inverse(), px = 1 / Math.hypot(M.a, M.b), q = inv.transformPoint(p), t = prefs.tool;
  const st = n.st = { id: e.pointerId, touch: e.pointerType === 'touch', t, v, M, inv, px, a: [[q.x, q.y]], sx: e.clientX, sy: e.clientY };
  if (t === 'erase') { st.r = 11 * px / n.z.s; rub(st, st.a[0]); }
  else if (t === 'text') st.hit = hitText(v, st.a[0]);
  else { st.c = (t === 'hi' ? HI : PEN)[prefs.color[t]]; st.w = SIZES[t][prefs.size[t]] * px; cur.liveInk.style.opacity = t === 'hi' ? .45 : 1; liveStroke(st, 0); }
});
stage.addEventListener('pointermove', e => {
  const n = noting, w = n?.ptr.get(e.pointerId); if (!w) return; w.x = e.clientX; w.y = e.clientY;
  if (n.pinch) {
    const [a, b] = [...n.ptr.values()].filter(p => p.touch); if (!b) return; const g = n.pinch, r = stage.getBoundingClientRect(), s = Math.min(6, Math.max(1, g.z.s * Math.hypot(a.x - b.x, a.y - b.y) / g.d)), mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
    return setZoom({ s, x: mx - (g.x - r.left - g.z.x) / g.z.s * s, y: my - (g.y - r.top - g.z.y) / g.z.s * s });
  }
  if (n.pan) return setZoom({ s: n.pan.z.s, x: n.pan.z.x + e.clientX - n.pan.x, y: n.pan.z.y + e.clientY - n.pan.y });
  const st = n.st; if (!st || st.id !== e.pointerId) return;
  const ev = e.getCoalescedEvents?.() || []; const from = st.a.length;
  for (const c of ev.length ? ev : [e]) {
    const p = st.inv.transformPoint(local(c)), l = st.a[st.a.length - 1];
    if (st.t === 'erase') rub(st, [p.x, p.y]);
    else if (Math.hypot(p.x - l[0], p.y - l[1]) > 1 * st.px / n.z.s) st.a.push([p.x, p.y]);
  }
  if (st.t === 'text') { if (st.hit && Math.hypot(e.clientX - st.sx, e.clientY - st.sy) > 7) { st.moved = true; const a = st.a[0], b = st.a[st.a.length - 1], m = { ...st.hit, p: [Math.round(st.hit.p[0] + b[0] - a[0]), Math.round(st.hit.p[1] + b[1] - a[1])] }; n.live = n.hist[n.at].map(x => x === st.hit ? m : x); paintInk(); } }
  else if (st.t !== 'erase' && st.a.length > from) liveStroke(st, from);
});
function lift(e) {
  const n = noting; if (!n?.ptr.delete(e.pointerId)) return;
  if (n.pinch) { if (![...n.ptr.values()].some(p => p.touch)) n.pinch = null; return; }
  if (n.pan) { n.pan = null; return; }
  const st = n.st; if (!st || st.id !== e.pointerId) return; if (e.type === 'pointercancel') return dropStroke();
  n.st = null; const { i, half } = st.v.sh.pg, base = { i, ...(half != null && { h: half }) };
  if (st.t === 'erase' || st.moved) { if (n.live) commit(n.live); return; }
  if (st.t === 'text') return Math.hypot(e.clientX - st.sx, e.clientY - st.sy) < 12 ? typeText(st, base) : undefined;
  const m = { ...base, t: st.t === 'hi' ? 'h' : 'p', c: st.c, w: Math.round(st.w * 10) / 10, p: pack(thin(st.a, .3 * st.px / n.z.s)) };
  commit([...n.hist[n.at], m]); clearLive();
}
stage.addEventListener('pointerup', lift); stage.addEventListener('pointercancel', lift);
stage.addEventListener('contextmenu', e => { if (noting) e.preventDefault(); });
let typing = null;
function typeText(st, base) {
  typing = { st, base }; $('txHead').textContent = st.hit ? '修改文字' : '加上文字'; $('txIn').value = st.hit?.s || ''; $('txGo').textContent = st.hit ? '儲存' : '放上去'; $('dText').showModal(); $('txIn').focus();
}
$('textForm').onsubmit = e => {
  e.preventDefault(); $('dText').close(); if (!noting || !typing) return;
  const { st, base } = typing, s = $('txIn').value.replace(/\s+$/, ''), all = noting.hist[noting.at]; typing = null;
  if (st.hit) { if (s !== st.hit.s) commit(s ? all.map(m => m === st.hit ? { ...m, s } : m) : all.filter(m => m !== st.hit)); return; }
  if (!s) return; const w = Math.round(SIZES.text[prefs.size.text] * st.px), rot = vget('rot', 0), up = [[0, -.65], [-.65, 0], [0, .65], [.65, 0]][rot];
  commit([...all, { ...base, t: 't', c: PEN[prefs.color.text], w, r: rot, s, p: [Math.round(st.a[0][0] + up[0] * w), Math.round(st.a[0][1] + up[1] * w)] }]);
};

/* ───────── 自己框出要留下的範圍 ─────────
   範圍用原始那一頁的比例存（0 到 1），所以轉向、換裝置都不會跑掉，也隨時可以改回來。 */
let cropping = null;
const cropKey = pg => pg.half == null ? String(pg.i) : pg.i + ':' + pg.half;
const turnUV = [(u, v) => [u, v], (u, v) => [1 - v, u], (u, v) => [1 - u, 1 - v], (u, v) => [v, 1 - u]];
function mapRect(q, rot) { const f = turnUV[rot & 3], [a, b] = f(q[0], q[1]), [c, d] = f(q[2], q[3]); return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]; }
const toView = (c, r) => mapRect([(c.x - r.x) / r.w, (c.y - r.y) / r.h, (c.x + c.w - r.x) / r.w, (c.y + c.h - r.y) / r.h], vget('rot', 0));
function toPage(q, r) { const [a, b, c, d] = mapRect(q, 4 - vget('rot', 0)); return { x: r.x + a * r.w, y: r.y + b * r.h, w: (c - a) * r.w, h: (d - b) * r.h }; }
async function startCrop() {
  if (!cur?.pages) return toast('樂譜還沒打開，等一下再試');
  cropping = { map: { ...cur.s.crops } }; history.pushState({ crop: 1 }, '');
  reader.classList.add('noting', 'clean'); $('cropBar').hidden = $('cropBox').hidden = false; await drawSheet();
}
function endCrop(closing) {
  if (!cropping) return; cropping = null; reader.classList.remove('noting'); $('cropBar').hidden = $('cropBox').hidden = true;
  if (!closing) { setCtl(); redraw(); }
}
function showCrop() { // 畫好頁面後，把框放上去
  const v = cur.views[0], pg = v.sh.pg, c = cropping; c.pg = pg; c.v = v;
  c.q = toView(c.map[cropKey(pg)] || trimTo(cur.scans[pg.i], pg.r), pg.r); placeCrop();
  const n = cur.pages.length; $('cPages').hidden = n < 2; $('cNo').textContent = `第 ${cur.page + 1} 頁，共 ${n} 頁`; $('cPrev').disabled = cur.page === 0; $('cNext').disabled = cur.page === n - 1;
}
function placeCrop() {
  const { q, v } = cropping, s = $('cropRect').style;
  s.left = v.x + q[0] * v.w + 'px'; s.top = v.y + q[1] * v.h + 'px'; s.width = (q[2] - q[0]) * v.w + 'px'; s.height = (q[3] - q[1]) * v.h + 'px';
}
$('cropRect').addEventListener('pointerdown', e => {
  if (!cropping || cropping.drag || e.button > 0) return; e.preventDefault(); $('cropRect').setPointerCapture(e.pointerId);
  cropping.drag = { id: e.pointerId, h: e.target.dataset.h || 'move', x: e.clientX, y: e.clientY, q: [...cropping.q] };
});
$('cropRect').addEventListener('pointermove', e => {
  const c = cropping, d = c?.drag; if (!d || d.id !== e.pointerId) return;
  const dx = (e.clientX - d.x) / c.v.w, dy = (e.clientY - d.y) / c.v.h, q = [...d.q], mw = Math.min(.5, 50 / c.v.w), mh = Math.min(.5, 50 / c.v.h), lim = (v, a, b) => Math.max(a, Math.min(b, v));
  if (d.h === 'move') { const w = q[2] - q[0], h = q[3] - q[1]; q[0] = lim(q[0] + dx, 0, 1 - w); q[1] = lim(q[1] + dy, 0, 1 - h); q[2] = q[0] + w; q[3] = q[1] + h; }
  else {
  if (d.h.includes('w')) q[0] = lim(q[0] + dx, 0, q[2] - mw); if (d.h.includes('e')) q[2] = lim(q[2] + dx, q[0] + mw, 1);
  if (d.h.includes('n')) q[1] = lim(q[1] + dy, 0, q[3] - mh); if (d.h.includes('s')) q[3] = lim(q[3] + dy, q[1] + mh, 1);
  }
  c.q = q; d.moved = true; placeCrop();
});
for (const t of ['pointerup', 'pointercancel']) $('cropRect').addEventListener(t, e => {
  const c = cropping, d = c?.drag; if (!d || d.id !== e.pointerId) return; c.drag = null; if (d.moved) c.map[cropKey(c.pg)] = toPage(c.q, c.pg.r);
});
$('cAuto').onclick = () => { delete cropping.map[cropKey(cropping.pg)]; showCrop(); };
$('cFull').onclick = () => { const { x, y, w, h } = cropping.pg.r; cropping.map[cropKey(cropping.pg)] = { x, y, w, h }; showCrop(); };
$('cPrev').onclick = () => turn(-1); $('cNext').onclick = () => turn(1); $('cNoBtn').onclick = () => history.back();
$('cDone').onclick = async () => {
  const s = cur.s = scores.get(cur.s.id), map = cropping.map; if (Object.keys(map).length) s.crops = map; else delete s.crops;
  vset('trim', true); saveScore(s); toast('已裁好，原本的樂譜沒有被改掉', 1800); history.back();
};
$('fCrop').onclick = async () => { const s = formState.score; $('dForm').close(); if (!cur) await openReader(s.id); startCrop(); };

/* ───────── 圖片、PDF 上的和弦升降 ─────────
   先在圖上找出每個和弦（只算一次，會同步），看譜時再把新的和弦畫上去，原本的檔案不會改到。
   s.chords[頁] = { h: 大寫字高, c: [[x, y, 寬, 高, 名稱, 基準線, 不確定], …] }，座標和筆記一樣，頁寬 = 5000。 */
let checking = null, finder;
const loadFinder = () => {
  finder ||= Promise.all([import('./chords.js'), fetch('chords.bin').then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })]).then(([m, b]) => { m.loadNet(b); return m; });
  finder.catch(() => { finder = null; }); return finder;
};
const allChords = s => Object.keys(s.chords || {}).sort((a, b) => a - b).flatMap(i => s.chords[i].c.map(c => c[4]));
function guessKey(names) { // 哪一個調最合這些和弦：調內和弦越多越像，頭尾的和弦加分
  const list = names.map(t => { const m = t.match(/^([A-G][#b]?)(.*)$/); return { r: noteNo(m[1]), q: /^(dim|°|m7b5|ø)/.test(m[2]) ? 'd' : /^(m(?!aj)|-)/.test(m[2]) ? 'm' : 'M', seven: /^7/.test(m[2]) }; }); if (!list.length) return null;
  const deg = { '0M': 2, '5M': 2, '7M': 2, '2m': 1.6, '4m': 1.6, '9m': 1.8, '11d': 1.2 }; let best = { v: -1 };
  for (let k = 0; k < 12; k++) {
    let v = 0; for (const c of list) { const d = (c.r - k + 12) % 12; v += deg[d + c.q] || 0; if (c.seven && d === 7) v += 1; if (c.seven && d === 0) v -= .8; } v /= list.length;
    for (const [c, w] of [[list[0], .25], [list[list.length - 1], .45]]) if (c.r === k && c.q === 'M') v += w; else if (c.r === (k + 9) % 12 && c.q === 'm') v += w * .8;
    if (v > best.v) best = { v, k };
  }
  const a = list[0], z = list[list.length - 1], rel = (best.k + 9) % 12, minor = z.r === rel && z.q === 'm' && a.r !== best.k; return { root: minor ? rel : best.k, minor };
}
function songKey(s, n) { // 目前彈的調，例如「E♭」
  if (s.type === 'chord') return n ? shiftedKey(s).replace('b', '♭').replace('#', '♯') : ''; const k = s.chords && guessKey(allChords(s)); if (!k) return '';
  const r = (k.root + n + 120) % 12; return pretty((useFlats(r, k.minor) ? FLAT : SHARP)[r] + (k.minor ? 'm' : ''));
}
const pretty = t => t.replace(/#/g, '♯').replace(/b/g, '♭');
const CHFONT = 'Arial,Roboto,"Noto Sans",sans-serif';
// 一段一段排：升降記號常常是別的字型補的，前後會空一大塊，所以照實際的墨水寬度貼緊
function chordRun(g, text, size) {
  let x = 0; const out = [];
  for (const p of text.split(/([♯♭])/)) if (p) {
    if (!/[♯♭]/.test(p)) { out.push([p, x]); x += g.measureText(p).width; continue; }
    const m = g.measureText(p), l = m.actualBoundingBoxLeft, r = m.actualBoundingBoxRight; x += size * .02; out.push([p, x + l]); x += l + r + size * .05;
  }
  return { out, w: x };
}
function paintChords(from, s, i, n) {
  const src = newCanvas(from.width, from.height), g = src.getContext('2d', { willReadFrequently: true }); g.drawImage(from, 0, 0); from.width = from.height = 1;
  const k = src.width / U, { h, c } = s.chords[i], key = guessKey(allChords(s)), flat = useFlats((key.root + n + 120) % 12, key.minor), cap = h * k, size = cap / .716, W = src.width, H = src.height;
  g.textBaseline = 'alphabetic'; g.font = `600 ${size}px ${CHFONT}`; g.fontKerning = 'normal';
  for (const [x, y, w, hh, t, base] of [...c].sort((a, b) => a[0] - b[0])) {
    const p = Math.max(1, Math.ceil(cap * .1)), run = chordRun(g, pretty(shift(t, n, flat)), size), need = run.w, X = Math.max(0, Math.floor(x * k) - p), Y = Math.max(0, Math.floor(y * k) - p), w0 = Math.min(W - X, Math.ceil(w * k) + 2 * p), h0 = Math.min(H - Y, Math.ceil(hh * k) + 2 * p); if (w0 < 3 || h0 < 3) continue;
    const wide = Math.min(W - X, Math.ceil(Math.max(w0, need + cap)) + 2), im = g.getImageData(X, Y, wide, h0), d = im.data, L = (a, b) => { const q = (b * wide + a) * 4; return d[q] * .3 + d[q + 1] * .59 + d[q + 2] * .11; };
    // 紙的顏色取這一小塊最亮的那一群，字的顏色取最暗的那一群，這樣藍色和弦還是藍色
    const px = []; for (let b = 0; b < h0; b++) for (let a = 0; a < w0; a++) px.push([L(a, b), (b * wide + a) * 4]); px.sort((a, b) => a[0] - b[0]);
    const mean = l => [0, 1, 2].map(q => Math.round(l.reduce((v, e) => v + d[e[1] + q], 0) / l.length)), ink = mean(px.slice(0, Math.max(1, px.length * .03 | 0))), paper = mean(px.slice(px.length * .6 | 0, Math.max(1, px.length * .95 | 0))), pl = paper[0] * .3 + paper[1] * .59 + paper[2] * .11, dark = (a, b) => L(a, b) < pl * .82;
    // 右邊還有多少空位，新的和弦比較長時才不會壓到別的字
    let room = wide; const top = Math.max(0, Math.round((base * k - cap) - Y)), bot = Math.min(h0, Math.round(base * k - Y)); find: for (let a = w0; a < wide; a++) for (let b = top; b < bot; b++) if (dark(a, b)) { room = a; break find; }
    for (let b = 0; b < h0; b++) { // 左右兩邊的底色接起來，把舊的字蓋掉，浮水印才不會破一塊
      const e = a => { const q = (b * wide + a) * 4; return dark(a, b) ? paper : [d[q], d[q + 1], d[q + 2]]; }, l = e(0), r = e(w0 - 1);
      for (let a = 0; a < w0; a++) { const q = (b * wide + a) * 4, f = a / (w0 - 1); for (let z = 0; z < 3; z++) d[q + z] = l[z] * (1 - f) + r[z] * f; }
    }
    g.putImageData(im, X, Y, 0, 0, w0, h0); const fit = Math.max(.5, Math.min(1, (room - p - cap * .12) / need));
    g.save(); g.translate(X + p, base * k); g.scale(fit, 1); g.fillStyle = `rgb(${ink})`; for (const [a, x] of run.out) g.fillText(a, x, 0); g.restore();
  }
  return src;
}
async function pagePixels(i) { // 縮放成辨識用的大小
  const z = cur.sizes[i], unit = Math.min(z.w, z.h * .8), k = Math.min(1400 / unit, Math.sqrt(9e6 / (z.w * z.h))), W = Math.round(z.w * k), H = Math.round(z.h * k), src = await cur.doc.draw(i, W), c = newCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high'; g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.drawImage(src, 0, 0, W, H); const d = g.getImageData(0, 0, W, H).data; src.width = c.width = 1; return { d, W, H };
}
async function haveChords(then) { // 還沒找過和弦的頁面先找一遍，找完讓使用者看過再套用
  const me = cur, s = me.s; if (!me.pages) { toast('樂譜還沒打開，等一下再試'); return false; }
  const todo = me.sizes.map((_, i) => i).filter(i => !s.chords?.[i]); if (!todo.length) return true;
  const pr = showProg('正在找和弦'), map = structuredClone(s.chords || {}); let kind = '', found = 0; $('prText').textContent = '第一次會比較久，之後就不用再找';
  try {
    pr.wait('第一次會比較久，之後就不用再找'); const m = await loadFinder();
    for (const [n, i] of todo.entries()) {
      const { d, W, H } = await pagePixels(i); const bar = v => { $('prBar').classList.remove('wait'); $('prBar').firstChild.style.transform = `scaleX(${(n + v) / todo.length})`; $('prBar').setAttribute('aria-valuenow', Math.round((n + v) / todo.length * 100)); };
      const r = await m.findChords(d, W, H, async v => { bar(v); await new Promise(r => setTimeout(r)); if (pr.stop) throw new Error('stop'); }), k = U / W, q = v => Math.round(v * k);
      map[i] = { h: q(r.cap), c: r.list.map(c => [q(c.x0), q(c.y0), q(c.x1 - c.x0), q(c.y1 - c.y0), c.t, q(c.base), ...(c.p < .8 ? [1] : [])]) }; found += r.list.length; if (r.list.length || !kind) kind = r.kind;
    }
  } catch (e) { pr.close(); if (e.message !== 'stop') { console.error(e); toast(navigator.onLine ? '沒有成功，請再試一次' : '第一次使用需要連上網路'); } return false; }
  pr.close(); if (cur === me) startCheck(map, then, kind); return false;
}
function startCheck(map, then, kind) {
  checking = { map: structuredClone(map), then, kind, seg: {} }; history.pushState({ check: 1 }, ''); reader.classList.add('noting', 'clean'); $('checkBar').hidden = $('checkBox').hidden = false; tellCheck(); drawSheet();
}
function tellCheck() {
  const all = Object.values(checking.map).flatMap(p => p.c), odd = all.filter(c => c[6]).length;
  $('ckText').textContent = !all.length ? '沒找到和弦，點一下和弦的位置就能加上' : `${all.length} 個和弦，點錯的就能改` + (odd ? `，橘色的 ${odd} 個不太確定` : '');
}
function endCheck(closing) {
  if (!checking) return; checking = null; reader.classList.remove('noting'); $('checkBar').hidden = $('checkBox').hidden = true; $('checkBox').replaceChildren(); if (!closing) { setCtl(); redraw(); }
}
function showCheck() {
  const v = cur.views[0], pg = v.sh.pg, M = pageMatrix(v), c = checking, n = cur.pages.length, at = [[0, 0], [1, 1]]; c.v = v; c.M = M;
  $('checkBox').replaceChildren(...(c.map[pg.i]?.c || []).flatMap(q => {
    const [a, b] = at.map(([x, y]) => M.transformPoint(new DOMPoint(q[0] + q[2] * x, q[1] + q[3] * y))), x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), w = Math.abs(a.x - b.x), h = Math.abs(a.y - b.y), mx = x0 + w / 2, my = y0 + h / 2;
    if (mx < v.x || mx > v.x + v.w || my < v.y || my > v.y + v.h) return [];
    const e = el('button', q[6] ? 'odd' : ''); e.append(el('span', '', pretty(q[4]))); e.style.cssText = `left:${x0 - 2}px;top:${y0 - 2}px;width:${w + 4}px;height:${h + 4}px`; e.setAttribute('aria-label', q[4]); e.onclick = () => editChord(q, pg.i); return e;
  }));
  $('kPages').hidden = n < 2; $('kNo').textContent = `第 ${cur.page + 1} 頁，共 ${n} 頁`; $('kPrev').disabled = cur.page === 0; $('kNext').disabled = cur.page === n - 1;
}
let fixing = null;
async function editChord(q, i, fresh) {
  fixing = { q, i, fresh }; $('chHead').textContent = fresh ? '加上和弦' : '這個和弦是？'; $('chDel').hidden = !!fresh; $('chErr').hidden = true; setChordText(q[4]); $('dChord').showModal();
  const c = $('chPic'), b = q, z = cur.sizes[i], me = fixing, pw = Math.max(b[2] + b[3] * 5, b[3] * 9), ph = b[3] * 2.4, out = 600; c.width = out; c.height = Math.round(out * ph / pw);
  const src = await cur.doc.draw(i, Math.min(z.w * 3, 2400)); if (fixing !== me) return; const k = src.width / U, g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, out, c.height); g.imageSmoothingQuality = 'high';
  const x = b[0] + b[2] / 2 - pw / 2, y = b[1] + b[3] / 2 - ph / 2, f = out / pw; g.drawImage(src, x * k, y * k, pw * k, ph * k, 0, 0, out, c.height); g.strokeStyle = '#E07A00'; g.lineWidth = 4; g.strokeRect((b[0] - x) * f - 6, (b[1] - y) * f - 6, b[2] * f + 12, b[3] * f + 12); src.width = 1;
}
function setChordText(t) { $('chIn').value = pretty(t); $('chErr').hidden = true; }
const chordText = () => $('chIn').value.replace(/\s+/g, '').replace(/♯|＃/g, '#').replace(/♭/g, 'b').replace(/^[a-g]/, c => c.toUpperCase()).replace(/\/([a-g])/, (m, c) => '/' + c.toUpperCase());
$('chKeys').onclick = e => {
  const k = e.target.closest('button')?.dataset.k; if (!k) return; const t = chordText();
  if (k === 'back') return setChordText(t.slice(0, -1)); if (/^[A-G]$/.test(k)) return setChordText(t.endsWith('/') ? t + k : t.replace(/^[A-G]?[#b]?/, k));
  if (/^[#b]$/.test(k) && !/\/[A-G]$/.test(t)) { const m = t.match(/^([A-G])([#b]?)(.*)$/); return m && setChordText(m[1] + (m[2] === k ? '' : k) + m[3]); }
  setChordText(t + k);
};
$('chordForm').onsubmit = e => {
  e.preventDefault(); const t = chordText(), f = fixing, c = checking; if (!f || !c) return $('dChord').close();
  if (!CHORD.test(t)) { $('chErr').textContent = t ? '這看起來不像和弦，例如 G、F♯m7、D/A' : '先選一個音名'; $('chErr').hidden = false; return; }
  const pg = c.map[f.i] ||= { h: f.q[3], c: [] }, q = [...f.q.slice(0, 4), t, f.q[5]]; if (f.fresh) { if (!pg.c.length) pg.h = f.q[5] - f.q[1]; pg.c.push(q); } else pg.c[pg.c.indexOf(f.q)] = q;
  $('dChord').close(); tellCheck(); showCheck();
};
$('chDel').onclick = () => { const f = fixing, pg = checking?.map[f?.i]; if (pg) pg.c = pg.c.filter(q => q !== f.q); $('dChord').close(); if (checking) { tellCheck(); showCheck(); } };
$('dChord').addEventListener('close', () => { fixing = null; });
async function addChordAt(e) { // 點在沒有框的地方：看看那裡是不是有漏掉的字，有就框住它
  const c = checking, me = cur, r = stage.getBoundingClientRect(), v = c.v, i = v?.sh.i; if (!v || document.querySelector('dialog[open]')) return;
  const p = c.M.inverse().transformPoint(new DOMPoint(e.clientX - r.left, e.clientY - r.top)), z = me.sizes[i]; if (p.x < 0 || p.x > U || p.y < 0 || p.y > U * z.h / z.w) return;
  const h = c.map[i]?.h || U * .014; let q = null;
  try { const m = await loadFinder(); c.seg[i] ||= pagePixels(i).then(({ d, W, H }) => ({ k: U / W, list: m.blocksOf(d, W, H) })); const { k, list } = await c.seg[i], near = list.map(g => ({ g, d: Math.hypot(Math.max(g.x0 * k - p.x, 0, p.x - g.x1 * k), Math.max(g.y0 * k - p.y, 0, p.y - g.y1 * k)) })).filter(o => o.d < h * .9 && (o.g.y1 - o.g.y0) * k < h * 2.2 && (o.g.x1 - o.g.x0) * k < h * 9).sort((a, b) => a.d - b.d)[0]; if (near) { const g = near.g, t = m.guess(g); q = [g.x0 * k, g.y0 * k, (g.x1 - g.x0) * k, (g.y1 - g.y0) * k, t, g.y1 * k].map(a => typeof a === 'number' ? Math.round(a) : a); } } catch (err) { console.warn(err); }
  if (checking !== c || cur !== me) return; q ||= [p.x - h * .6, p.y - h / 2, h * 1.2, h, '', p.y + h / 2].map(a => typeof a === 'number' ? Math.round(a) : a);
  const same = c.map[i]?.c.find(o => Math.min(o[0] + o[2], q[0] + q[2]) - Math.max(o[0], q[0]) > Math.min(o[2], q[2]) * .5 && Math.min(o[1] + o[3], q[1] + q[3]) - Math.max(o[1], q[1]) > Math.min(o[3], q[3]) * .5); same ? editChord(same, i) : editChord(q, i, true);
}
$('kPrev').onclick = () => turn(-1); $('kNext').onclick = () => turn(1); $('kNoBtn').onclick = () => history.back();
$('kDone').onclick = async () => {
  const c = checking, s = cur.s = scores.get(cur.s.id); for (const p of Object.values(c.map)) p.c = p.c.map(q => q.slice(0, 6)); s.chords = c.map; if (c.then != null) s.transpose = c.then;
  if (c.kind && ['吉他譜', '五線譜', '簡譜'].includes(s.kind)) s.kind = c.kind;
  if (!allChords(s).length) { delete s.chords; s.transpose = 0; } saveScore(s); setHead(); history.back(); if (s.transpose && s.kind === '五線譜') toast('和弦換好了，五線譜的音符還是原調');
};
$('tCheck').onclick = () => startCheck(cur.s.chords, null, '');

/* ───────── 同一份樂譜的頁面：加頁、排順序、移除 ───────── */
let paging = null;
$('fPages').onclick = async () => {
  const s = formState.score, my = paging = { id: s.id, list: [], old: [] }; $('pgList').replaceChildren(el('p', 'tip', '正在讀取頁面…')); $('pgSave').disabled = true; $('dPages').showModal();
  try {
    const doc = my.doc = await openDoc(s); if (paging !== my) return doc?.close();
    if (!doc) { $('pgList').replaceChildren(el('p', 'tip', '這份樂譜還沒下載到這台裝置，先按雲朵同步。')); return; }
    my.old = doc.refs; my.list = doc.refs.map(([fid, k], i) => ({ fid, k, draw: () => doc.draw(i, 150) })); drawPagesList();
  } catch (e) { console.error(e); $('pgList').replaceChildren(el('p', 'tip', '這個檔案打不開。')); }
};
$('dPages').addEventListener('close', () => { paging?.doc?.close(); paging?.extra?.forEach(d => d.close()); paging = null; });
let pgLine = Promise.resolve();
function drawPagesList() {
  const my = paging, L = my.list; $('pgSave').disabled = !L.length;
  $('pgList').replaceChildren(...L.map((p, i) => {
    const r = el('div', 'or'), im = el('span', 'pgT'), t = el('span', '', `第 ${i + 1} 頁`), up = el('button', '', '↑'), dn = el('button', '', '↓'), x = el('button', 'danger', '移除');
    if (p.cv) im.append(p.cv); else { pgLine = pgLine.then(async () => { if (paging === my) { p.cv = await p.draw(); im.append(p.cv); } }).catch(() => {}); }
    if (p.blob) t.append(el('small', '', ' 新加入'));
    up.disabled = !i; dn.disabled = i === L.length - 1; x.disabled = L.length === 1; up.setAttribute('aria-label', '往前'); dn.setAttribute('aria-label', '往後');
    const mv = d => { [L[i], L[i + d]] = [L[i + d], L[i]]; drawPagesList(); }; up.onclick = () => mv(-1); dn.onclick = () => mv(1); x.onclick = () => { L.splice(i, 1); drawPagesList(); };
    r.append(im, t, up, dn, x); return r;
  }));
}
$('pgAdd').onclick = () => openPicker($('pgFile'));
$('pgFile').onchange = async () => {
  const files = pickedFiles($('pgFile')).sort((a, b) => collator.compare(a.name, b.name)), my = paging; if (!files.length || !my) return; let bad = 0;
  const pr = showProg('加入頁面'); let at = 0;
  for (const f of files) {
    await pr.set(at++, files.length, f.name); if (pr.stop) break;
    try {
      const pdf = String.fromCharCode(...new Uint8Array(await f.slice(0, 1024).arrayBuffer())).includes('%PDF-'), blob = pdf ? new Blob([f], { type: 'application/pdf' }) : await shrink(f), doc = pdf ? await openPdf(blob) : await openImages([blob]), fid = uid();
      if (paging !== my) return doc.close(); (my.extra ||= []).push(doc);
      for (let k = 0; k < doc.n; k++) my.list.push({ fid, k, blob, draw: () => doc.draw(k, 150) });
    } catch (e) { console.warn(e); bad++; }
  }
  pr.close(); if (paging !== my) return;
  drawPagesList(); $('pgList').lastChild?.scrollIntoView({ block: 'nearest' }); toast(bad ? `有 ${bad} 個檔案打不開` : '加到最後面了，記得按儲存');
};
$('pgSave').onclick = async () => {
  const { id, list, old } = paging, s = scores.get(id), refs = list.map(p => [p.fid, p.k]), same = (a, b) => a[0] === b[0] && a[1] === b[1]; $('pgSave').disabled = true;
  try {
    for (const p of list) if (p.blob && !s.files.some(f => f.id === p.fid)) { await put('blobs', p.fid, p.blob); s.files.push({ id: p.fid, mime: p.blob.type, size: p.blob.size }); }
    for (const f of s.files.filter(f => !refs.some(r => r[0] === f.id))) { // 整個檔案都不用了，雲端的也移到垃圾桶
      s.files = s.files.filter(x => x !== f); await del('blobs', f.id); if (f.driveId) await saveScore({ id: 'gone:' + f.id, type: 'gone', deleted: true, files: [f] });
    }
    // 頁碼變了，裁切範圍和筆記要跟著原本那一頁走
    const to = i => refs.findIndex(r => old[i] && same(r, old[i]));
    if (s.crops) { const m = {}; for (const k in s.crops) { const [i, h] = k.split(':'), n = to(+i); if (n >= 0) m[h == null ? n : n + ':' + h] = s.crops[k]; } s.crops = m; }
    if (s.chords) { const m = {}; for (const i in s.chords) { const n = to(+i); if (n >= 0) m[n] = s.chords[i]; } s.chords = m; }
    const nt = scores.get('note:' + id); if (nt && !nt.deleted && nt.marks?.length) { const marks = nt.marks.flatMap(m => { const n = to(m.i); return n < 0 ? [] : n === m.i ? [m] : [{ ...m, i: n }]; }); if (marks.some((m, k) => m !== nt.marks[k]) || marks.length !== nt.marks.length) { nt.marks = marks; await saveScore(nt); } }
    s.pages = refs; await saveScore(s);
    $('dPages').close(); $('dForm').close(); drawLib(); toast(`已儲存，這份樂譜有 ${refs.length} 頁`);
    if (cur?.s.id === id) openReader(id, cur.set, true);
  } catch (e) { console.error(e); $('pgSave').disabled = false; toast(e?.name === 'QuotaExceededError' ? '這台裝置的空間不夠了' : '沒有存成功，請再試一次'); }
};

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
  const o = stage.getBoundingClientRect(); checkBack([...inner.children].slice(0, 4).filter(x => x.textContent.trim()).map(x => { const q = (x.querySelector('.sg') || x).getBoundingClientRect(); return { x: q.left - o.left, y: q.top - o.top + stage.scrollTop }; }));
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
const transpose = async d => {
  const s = cur.s = scores.get(cur.s.id); let t = d ? (s.transpose || 0) + d : 0; if (t > 11 || t < -11) t = 0;
  if (s.type !== 'chord' && !(await haveChords(t))) return; if (cur?.s.id !== s.id) return;
  s.transpose = t; setCtl(); setHead(); if (s.type === 'chord') drawSong(); else drawSheet(); await saveScore(s);
};
$('tVal').onclick = () => { if (cur.s.transpose) { transpose(0); toast('回到原調', 1200); } };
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
