// 從樂譜上方讀出歌名。圖片只在這台裝置上辨識，不會上傳；第一次使用會下載約 9 MB 的辨識資料。
const CDN = 'https://cdn.jsdelivr.net/npm/';
let worker, toTrad, idle;
async function ready() {
  worker ||= (async () => {
    const m = await import(CDN + 'tesseract.js@7.0.0/dist/tesseract.esm.min.js'), T = m.default || m;
    const w = await T.createWorker(['chi_tra', 'chi_sim', 'eng'], 1, {
      workerPath: CDN + 'tesseract.js@7.0.0/dist/worker.min.js', corePath: CDN + 'tesseract.js-core@7.0.0' });
    await w.setParameters({ tessedit_pageseg_mode: '7', user_defined_dpi: '300' });
    return w;
  })();
  worker.catch(() => { worker = null; });
  clearTimeout(idle); idle = setTimeout(stop, 90000); // 一陣子沒用就釋放記憶體
  return worker;
}
async function stop() { const w = worker; worker = null; if (w) (await w.catch(() => null))?.terminate(); }
function trad(t) {
  toTrad ||= import(CDN + 'opencc-js@1.4.2/dist/esm/cn2t.js').then(o => o.Converter({ from: 'cn', to: 'tw' }));
  toTrad.catch(() => { toTrad = null; });
  return toTrad.then(f => f(t));
}

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/;
export async function tidy(raw) {
  let t = raw.replace(/\s+/g, ' ').trim();
  t = t.replace(/([\u3000-\u9fff\uff00-\uffef]) (?=[\u3000-\u9fff\uff00-\uffef])/g, '$1').replace(/^[\s\-_—–=.,、。:：|~"'“”‘’*#]+|[\s\-_—–=,、。:：|~"'“‘*#]+$/g, '').trim();
  t = t.replace(/([(（《「]) /g, '$1').replace(/ ([)）》」])/g, '$1').replace(/([\u3400-\u9fff]) ([(（《「])/g, '$1$2');
  return HAN.test(t) ? trad(t) : t;
}
// 「啟程《十年復刻版》」只留歌名；整個都在書名號裡的就拿掉書名號
export const shorten = t => t.replace(/^(.*[\u3400-\u9fffA-Za-z].*?)\s*[《〈<«].*$/, '$1').replace(/^[《〈«](.+?)[》〉»]?$/, '$1').trim();
export const looksTitle = t => (HAN.test(t) || (t.match(/[A-Za-z]/g) || []).length >= 3) && !/^(key|capo|tempo|page|1\s*=|詞|曲|詞曲|作詞|作曲)/i.test(t) && t.length <= 60;

// 找出最上面、最大、最靠中間的那一行字
export function blocks(src) {
  const W = 620, H = Math.round(src.height * W / src.width), c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.drawImage(src, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data, on = new Uint8Array(W * H);
  const lum = new Float32Array(W * H); for (let i = 0; i < W * H; i++) lum[i] = d[i * 4] * .3 + d[i * 4 + 1] * .59 + d[i * 4 + 2] * .11;
  const paper = lum.slice().sort()[Math.floor(W * H * .7)], cut = paper * .62;
  for (let i = 0; i < W * H; i++) on[i] = lum[i] < cut ? 1 : 0;
  // 橫向填補小間隔，讓同一行字連在一起
  const fill = new Uint8Array(on), G = 9;
  for (let y = 0; y < H; y++) { let last = -99; for (let x = 0; x < W; x++) if (on[y * W + x]) { if (x - last > 1 && x - last <= G) fill.fill(1, y * W + last, y * W + x); last = x; } }
  const id = new Uint8Array(W * H), out = [], st = [];
  for (let i = 0; i < W * H; i++) {
    if (!fill[i] || id[i]) continue;
    let x0 = W, x1 = 0, y0 = H, y1 = 0; st.push(i); id[i] = 1;
    while (st.length) {
      const p = st.pop(), x = p % W, y = (p - x) / W; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy, q = Y * W + X; if (X >= 0 && X < W && Y >= 0 && Y < H && fill[q] && !id[q]) { id[q] = 1; st.push(q); } }
    }
    out.push({ x0, x1: x1 + 1, y0, y1: y1 + 1 });
  }
  // 第一條橫跨整頁的線就是樂譜開始的地方，下面不用看
  const staff = Math.min(H, ...out.filter(b => b.x1 - b.x0 > W * .72 && b.y1 - b.y0 < H * .5 && b.y0 > H * .06).map(b => b.y0));
  let bs = out.filter(b => b.y1 - b.y0 >= 5 && b.y0 < staff);
  bs.sort((a, b) => a.x0 - b.x0);
  for (let again = true; again;) { // 同一行、差不多高、離得不遠的合起來
    again = false;
    outer: for (let i = 0; i < bs.length; i++) for (let j = 0; j < bs.length; j++) {
      if (i === j) continue; const a = bs[i], b = bs[j], ha = a.y1 - a.y0, hb = b.y1 - b.y0, h = Math.max(ha, hb);
      const over = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0), gap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      if (over > Math.min(ha, hb) * .6 && Math.min(ha, hb) > h * .45 && gap < h * (Math.min(ha, hb) > h * .7 ? 2.6 : 1.5) && gap > -h) {
        bs[i] = { x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1), y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1) }; bs.splice(j, 1); again = true; break outer;
      }
    }
  }
  const k = src.width / W;
  return bs.map(b => {
    const h = b.y1 - b.y0, w = b.x1 - b.x0, off = Math.abs((b.x0 + b.x1) / 2 - W / 2) / (W / 2);
    return { x: b.x0 * k, y: b.y0 * k, w: w * k, h: h * k, score: h * (1 - .55 * off) * (1 - .3 * b.y0 / H) * (w < h * 1.4 ? .45 : 1) };
  }).filter(b => b.h < src.width * .14).sort((a, b) => b.score - a.score);
}
function limit(p, ms) { // 卡住就放棄這一份，不要拖住後面的
  let t; const late = new Promise((_, no) => { t = setTimeout(() => { stop(); no(new Error('timeout')); }, ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}
export async function readTitle(src) {
  const w = await ready(); let best = null;
  for (const b of blocks(src).slice(0, 4)) {
    // 用幾種大小各讀一次，選最有把握的
    let data = null;
    for (const [px, margin] of [[60, .35], [40, .5], [32, .5]]) {
      const pad = b.h * margin, k = px / b.h, c = document.createElement('canvas');
      c.width = Math.round((b.w + pad * 2) * k); c.height = Math.round((b.h + pad * 2) * k);
      if (c.width > 3000) continue;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high';
      g.drawImage(src, b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2, 0, 0, c.width, c.height);
      const r = (await limit(w.recognize(c.toDataURL('image/png')), 25000)).data; if (!data || r.confidence > data.confidence) data = r;
    }
    if (!data) continue;
    const t = shorten(await tidy(data.text));
    if (!looksTitle(t) || data.confidence < 45) continue;
    const s = b.score * (.5 + data.confidence / 200);
    if (!best || s > best.s) best = { t, s, conf: data.confidence };
    if (data.confidence > 80) break;
  }
  return best ? best.t : '';
}
