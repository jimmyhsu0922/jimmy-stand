// 在樂譜圖片上找出和弦、認出名稱。全部在這台裝置上算，不會上傳。
// 作法：先圈出所有小字塊，再用一個只學過和弦字的小模型（chords.bin）逐塊讀，最後看整行像不像和弦行。
const CH = 'ABCDEFGabdgijmnsuoM#°øΔ+-/():=0123456789~';
const Q = '(?:maj|min|dim|aug|sus|add|no|m|M|°|ø|Δ|\\+)', NAME = `[A-G][#b]?(?:${Q}|-(?=\\d)|[#b]?(?:13|11|\\d)|\\((?:${Q}|[#b]?\\d+)+\\)|/9)*(?:/[A-G][#b]?)?`;
const ONE = new RegExp(`^${NAME}$`), HEAD = new RegExp(`^${NAME}`);
export const isChord = t => ONE.test(t);

/* ── 模型 ── */
let net;
export function loadNet(buf) { // 每層：kh kw ph pw poolh poolw in out，接著每個輸出一個倍率、一個偏移，再來是 8 位元的權重
  const d = new DataView(buf), n = d.getInt32(0, true), L = []; let p = 4;
  for (let i = 0; i < n; i++) {
    const a = Array.from({ length: 8 }, (_, k) => d.getInt32(p + k * 4, true)); p += 32; const [kh, kw, ph, pw, sh, sw, ci, co] = a, m = kh * kw * ci;
    const s = new Float32Array(buf.slice(p, p + co * 4)); p += co * 4; const b = new Float32Array(buf.slice(p, p + co * 4)); p += co * 4;
    const q = new Int8Array(buf, p, co * m), w = new Float32Array(co * m); p += co * m; p += (4 - p % 4) % 4; for (let o = 0, t = 0; o < co; o++) for (let k = 0; k < m; k++, t++) w[t] = q[t] * s[o];
    L.push({ kh, kw, ph, pw, sh, sw, ci, co, b, w });
  }
  net = L; return L;
}
function run(x, H, W) {
  let C = 1;
  net.forEach((l, n) => {
    const oh = H + 2 * l.ph - l.kh + 1, ow = W + 2 * l.pw - l.kw + 1, y = new Float32Array(l.co * oh * ow), plane = H * W, op = oh * ow; let t = 0;
    for (let o = 0; o < l.co; o++) {
      const base = o * op;
      for (let c = 0; c < C; c++) for (let a = 0; a < l.kh; a++) for (let b = 0; b < l.kw; b++, t++) {
        const w = l.w[t]; if (!w) continue; const dx = b - l.pw, x0 = Math.max(0, -dx), x1 = Math.min(ow, W - dx);
        for (let r = Math.max(0, l.ph - a), re = Math.min(oh, H + l.ph - a); r < re; r++) { const s = c * plane + (r + a - l.ph) * W + dx, e = base + r * ow; for (let k = x0; k < x1; k++) y[e + k] += w * x[s + k]; }
      }
      const bias = l.b[o], last = n === net.length - 1; for (let k = base; k < base + op; k++) { const v = y[k] + bias; y[k] = last || v > 0 ? v : 0; }
    }
    x = y; C = l.co; H = oh; W = ow;
    if (l.sh > 1 || l.sw > 1) {
      const ph = Math.floor(H / l.sh), pw = Math.floor(W / l.sw), z = new Float32Array(C * ph * pw);
      for (let c = 0; c < C; c++) for (let r = 0; r < ph; r++) for (let k = 0; k < pw; k++) { let m = -1e9; for (let a = 0; a < l.sh; a++) for (let b = 0; b < l.sw; b++) m = Math.max(m, x[c * H * W + (r * l.sh + a) * W + k * l.sw + b]); z[c * ph * pw + r * pw + k] = m; }
      x = z; H = ph; W = pw;
    }
  });
  return { x, C, T: W };
}
const TALL = 32, INK = 22;
function crop(lum, W, H, g) { // 把字塊縮放成固定高度
  const h = g.y1 - g.y0, k = INK / h, pad = 3.5 / k, x0 = g.x0 - pad, w = Math.max(16, Math.round((g.x1 - g.x0 + pad * 2) * k)), y0 = (g.y0 + g.y1) / 2 - TALL / k / 2, o = new Float32Array(TALL * w), n = Math.max(1, Math.round(1 / k));
  const at = (x, y) => { x = Math.max(0, Math.min(W - 1.001, x)); y = Math.max(0, Math.min(H - 1.001, y)); const a = x | 0, b = y | 0, u = x - a, v = y - b, i = b * W + a; return (lum[i] * (1 - u) + lum[i + 1] * u) * (1 - v) + (lum[i + W] * (1 - u) + lum[i + W + 1] * u) * v; };
  for (let r = 0; r < TALL; r++) for (let c = 0; c < w; c++) { let s = 0; for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) s += at(x0 + (c + (b + .5) / n) / k - .5, y0 + (r + (a + .5) / n) / k - .5); o[r * w + c] = s / n / n; }
  const so = o.slice().sort(), lo = so[Math.floor(so.length * .01)], hi = so[Math.floor(so.length * .85)], d = Math.max(hi - lo, 20); for (let i = 0; i < o.length; i++) o[i] = Math.max(0, Math.min(1.1, (hi - o[i]) / d));
  return { o, w, x0, k };
}
function read(lum, W, H, g) { // 回傳每個字、信心、在頁面上的左右位置
  const { o, w, x0, k } = crop(lum, W, H, g), { x, C, T } = run(o, TALL, w), out = []; let last = 0;
  for (let t = 0; t < T; t++) {
    let m = -1e9, b = 0, s = 0; for (let c = 0; c < C; c++) { const v = x[c * T + t]; if (v > m) { m = v; b = c; } } for (let c = 0; c < C; c++) s += Math.exp(x[c * T + t] - m);
    const p = 1 / s, X = x0 + (t + .5) * 2 / k; if (b && b !== last) out.push({ c: CH[b - 1], p, a: X, b: X }); else if (b) { const q = out[out.length - 1]; q.p = Math.max(q.p, p); q.b = X; } last = b;
  }
  out.h = g.h || g.y1 - g.y0;
  // 讀出來不成和弦、或沒把握時，從其他可能的讀法裡挑一個合理的（例如 Gsusu → Gsus4）
  const s = out.map(q => q.c).join(''), roots = (s.match(/[A-G]/g) || []).length, junk = (s.match(/~/g) || []).length;
  if (roots && junk <= 2 && (!split(out) || out.some(q => q.p < .7) || RARE.test(s))) { const alt = beam(x, C, T, x0, k, out.h); if (alt) return alt; }
  return out;
}
const RARE = /[A-G][#b]?[1-5](?![\d])/; // B5、D3 這種名字很少見，多半是 B♭、D7 看錯
function beam(x, C, T, x0, k, h) {
  let B = new Map([['', { b: 1, n: 0, at: [] }]]); // b：最後是空白的機率，n：最後是字的機率
  for (let t = 0; t < T; t++) {
    let m = -1e9, z = 0; for (let c = 0; c < C; c++) m = Math.max(m, x[c * T + t]); for (let c = 0; c < C; c++) z += Math.exp(x[c * T + t] - m); const P = []; for (let c = 0; c < C; c++) { const p = Math.exp(x[c * T + t] - m) / z; if (p > .004) P.push([c, p]); }
    const N = new Map(), add = (key, b, n, at) => { const o = N.get(key); if (o) { o.b += b; o.n += n; } else N.set(key, { b, n, at }); };
    for (const [key, o] of B) for (const [c, p] of P) {
      if (!c) { add(key, (o.b + o.n) * p, 0, o.at); continue; } const ch = CH[c - 1], same = key.endsWith(ch) && key; if (same) add(key, 0, o.n * p, o.at); const q = (same ? o.b : o.b + o.n) * p; if (q > 0) add(key + ch, 0, q, [...o.at, t]);
    }
    const L = [...N].sort((a, b) => b[1].b + b[1].n - a[1].b - a[1].n).slice(0, 14), top = L[0][1].b + L[0][1].n; for (const [, o] of L) { o.b /= top; o.n /= top; } B = new Map(L);
  }
  let sum = 0, best = null; for (const [key, o] of B) { const p = o.b + o.n; sum += p; const r = [...key].map((c, i) => { const X = x0 + (o.at[i] + .5) * 2 / k; return { c, p: 1, a: X, b: X }; }), q = (r.h = h, split(r)), v = q ? p * (q.list.some(c => RARE.test(c.t)) ? .15 : 1) : 0; if (v > (best?.v || 0)) best = { v, p, r }; }
  if (!best || best.p / sum < .03) return null; const p = best.p / sum; for (const q of best.r) q.p = p; return best.r;
}

/* ── 圈出字塊 ── */
function components(on, W, H, x0, y0, x1, y1) {
  const id = new Uint8Array(on.length), st = [], cc = [];
  for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
    const i = sy * W + sx; if (!on[i] || id[i]) continue; let a = W, b = 0, c = H, d = 0, n = 0; st.push(i); id[i] = 1;
    while (st.length) { const p = st.pop(), x = p % W, y = (p - x) / W; n++; if (x < a) a = x; if (x > b) b = x; if (y < c) c = y; if (y > d) d = y;
      for (let Y = Math.max(y0, y - 1); Y <= y + 1 && Y < y1; Y++) for (let X = Math.max(x0, x - 1); X <= x + 1 && X < x1; X++) { const q = Y * W + X; if (on[q] && !id[q]) { id[q] = 1; st.push(q); } } }
    cc.push({ x0: a, x1: b + 1, y0: c, y1: d + 1, n });
  }
  return cc;
}
function segments(lum, W, H, U) {
  // 和附近的亮度比，才不會被浮水印或陰影影響
  const S = new Float64Array((W + 1) * (H + 1)), R = Math.round(U * .02), on = new Uint8Array(W * H), soft = new Uint32Array(H); // soft：每一列有多少淡墨，細細的五線要看這個
  for (let y = 0; y < H; y++) { let r = 0; for (let x = 0; x < W; x++) { r += lum[y * W + x]; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + r; } }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = Math.max(0, x - R), b = Math.min(W, x + R), c = Math.max(0, y - R), d = Math.min(H, y + R), m = (S[d * (W + 1) + b] - S[c * (W + 1) + b] - S[d * (W + 1) + a] + S[c * (W + 1) + a]) / ((b - a) * (d - c)), v = lum[y * W + x];
    if (m - v > 14) { soft[y]++; if (v < m * .78 && m - v > 26) on[y * W + x] = 1; }
  }
  const lo = U * .0065, hi = U * .045, isBig = c => c.x1 - c.x0 > hi * 1.2 || c.y1 - c.y0 > hi; let cc = components(on, W, H, 0, 0, W, H); const big = cc.filter(isBig);
  // 圓滑線、底線黏到和弦時，把細線的部分擦掉再看一次
  for (const g of big) {
    if (g.x1 - g.x0 < hi * 1.2 || g.y1 - g.y0 > hi) continue; const w = g.x1 - g.x0, h = g.y1 - g.y0, part = new Uint8Array(W * H).fill(0, 0, 0); let any = false;
    for (let x = g.x0; x < g.x1; x++) { let a = -1, b = 0; for (let y = g.y0; y < g.y1; y++) if (on[y * W + x]) { if (a < 0) a = y; b = y; } if (a >= 0 && b - a >= lo * .45) { any = true; for (let y = a; y <= b; y++) part[y * W + x] = on[y * W + x]; } }
    if (any) cc.push(...components(part, W, H, g.x0, g.y0, g.x1, g.y1).filter(c => !isBig(c) && c.y1 - c.y0 >= lo).map(c => Object.assign(c, { cut: true })));
  }
  const ps = cc.filter(c => { const h = c.y1 - c.y0, w = c.x1 - c.x0; return h <= hi && w <= hi * 1.6 && Math.max(w, h) >= lo * .45 && !(w > h * 5 && h < lo * .5 && w > hi * .7); }).sort((a, b) => a.x0 - b.x0);
  const seg = [], used = new Set();
  for (const c of ps) {
    if (used.has(c) || c.y1 - c.y0 < lo) continue; const g = { x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1, h: c.y1 - c.y0, top: c.y0, bot: c.y1, cut: c.cut }; used.add(c);
    for (let more = true; more;) { more = false;
      for (const d of ps) {
        if (used.has(d)) continue; if (d.x0 > g.x1 + g.h) break; if (Math.max(d.x0 - g.x1, g.x0 - d.x1) > g.h * .42) continue;
        const dh = d.y1 - d.y0, ov = Math.min(d.y1, g.bot) - Math.max(d.y0, g.top - g.h * .45); if (ov < dh * .6 || d.y1 > g.bot + g.h * .3 || dh > g.h * 2.1) continue;
        used.add(d); more = true; g.cut ||= d.cut; g.x0 = Math.min(g.x0, d.x0); g.x1 = Math.max(g.x1, d.x1); g.y0 = Math.min(g.y0, d.y0); g.y1 = Math.max(g.y1, d.y1);
        if (dh > g.h && dh < g.h * 1.45) { g.h = dh; g.top = Math.min(g.top, d.y0); g.bot = Math.max(g.bot, d.y1); }
      } }
    seg.push(g);
  }
  return { on, big, soft, seg: seg.filter(g => g.y1 - g.y0 >= lo && g.y1 - g.y0 < hi * 1.3 && g.x1 - g.x0 > (g.y1 - g.y0) * .3) };
}

/* ── 這一頁是哪一種譜 ── */
function staves(soft, W, H) { // 找等距的長橫線：五條一組是五線譜，六條一組是六線譜
  const ys = []; for (let y = 0, last = -9; y < H; y++) { if (soft[y] > W * (W > H * 1.15 ? .3 : .55)) { if (y - last > 2) ys.push(y); last = y; } }
  const has = v => ys.find(y => Math.abs(y - v) <= Math.max(2, W * .0018)); let five = 0, six = 0, end = -1;
  for (const y of ys) { if (y <= end) continue; for (const z of ys) { const d = z - y; if (d < W * .004 || d > W * .02) continue; let n = 1, v = z; while (v != null) { n++; const u = v; v = has(u + d); if (v === u) break; } if (n === 5 || n === 6) { n === 5 ? five++ : six++; end = y + d * n; break; } } }
  return { five, six };
}

/* ── 主程式 ── */
const split = r => { // 「Intro:C」「Am-Am/Ab」「C(2.」→ 一個一個和弦；不像和弦就回傳 null
  // 和弦旁邊隔一點點的 ★ ◆ ↑ 之類的記號，先拿掉再看；黏得很近的是英文單字，不能拿掉
  let at = 0; const far = (a, b) => b.a - a.b > r.h * .92, H1 = r.h; if (r.length > 1 && H1) { r = [...r]; r.h = H1; if (/[~1]/.test(r[0].c) && /[A-G]/.test(r[1].c) && (r[0].c === '1' || far(r[0], r[1]))) { r.shift(); at = 1; } const n = r.length; if (n > 1 && /[~1]/.test(r[n - 1].c) && (r[n - 1].c === '1' && /[#b\dm]/.test(r[n - 2].c) && at || far(r[n - 2], r[n - 1]))) r.pop(); }
  const s = r.map(x => x.c).join(''), out = []; let i = 0, open = false, label = false; const m = s.match(/^.*[:=]/); if (m && m[0].length > 1) { i = m[0].length; label = true; } else { const k = s.match(/^~?[1-4]~?(?=[A-G])/); if (k) i = k[0].length; } // 「1. Gm6」這種反覆記號
  while (i < s.length) {
    if (/[-()+]/.test(s[i])) { if (s[i] === '(') open = true; i++; continue; }
    const c = s.slice(i).match(HEAD); if (c) { let t = c[0]; out.push({ t, i: i + at, n: t.length }); i += t.length; if (i < s.length && !/[-()A-G]/.test(s[i])) return null; continue; }
    if (open && /[\d~.]/.test(s[i])) { i++; continue; } return null;
  }
  return out.length ? { list: out, label } : null;
};
export async function findChords(rgba, W, H, tick = () => {}) {
  const lum = new Float32Array(W * H); for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = rgba[j] * .3 + rgba[j + 1] * .59 + rgba[j + 2] * .11;
  const U = Math.min(W, H * .8), { on, big, soft, seg } = segments(lum, W, H, U), all = []; let n = 0;
  for (const g of seg) {
    if (++n % 12 === 0) await tick(n / seg.length); const h = g.y1 - g.y0; if (g.x1 - g.x0 > h * 14) { all.push({ g, r: [], s: '~~~~' }); continue; }
    const r = read(lum, W, H, g); all.push({ g, r, s: r.map(x => x.c).join('') });
  }
  // 從圓滑線上切下來的字，可能還黏著一小段線：照一般和弦的高度，從上面或下面再切一次
  const hh = all.filter(a => split(a.r)).map(a => a.g.y1 - a.g.y0).sort((a, b) => a - b), std = hh[hh.length >> 1];
  if (std) for (const a of all) { const g = a.g; if (!g.cut || split(a.r) || g.y1 - g.y0 < std * 1.15) continue;
    for (const [y0, y1] of [[g.y0, g.y0 + std], [g.y0, g.y0 + std * 1.15], [g.y1 - std, g.y1]]) { const t = { ...g, y0: Math.round(y0), y1: Math.round(y1) }, r = read(lum, W, H, t); if (split(r) && Math.min(...r.map(q => q.p)) > .6) { a.g = t; a.r = r; a.s = r.map(x => x.c).join(''); break; } }
  }
  const chords = [];
  for (const a of all) {
    const p = split(a.r); a.ok = !!p; if (!p) continue; const { g, r } = a;
    // 下面緊接著指法圖的不換（圖不會跟著變，換了反而錯）
    const h = g.y1 - g.y0, cx = (g.x0 + g.x1) / 2; if (big.some(b => b.y0 > g.y0 && b.y0 - g.y1 < h * 1.6 && cx > b.x0 && cx < b.x1 && b.x1 - b.x0 > h * 1.8 && b.x1 - b.x0 < h * 9 && b.y1 - b.y0 > h * 2.2 && b.y1 - b.y0 < h * 9 && Math.abs(Math.log((b.x1 - b.x0) / (b.y1 - b.y0))) < .6)) { a.fig = true; continue; }
    p.list.forEach((c, k) => {
      const f = r[c.i], e = r[c.i + c.n - 1], pv = r[c.i - 1], nx = r[c.i + c.n]; let x0 = pv ? (pv.b + f.a) / 2 : g.x0, x1 = nx ? (e.b + nx.a) / 2 : g.x1;
      const ink = x => { for (let y = g.y0; y < g.y1; y++) if (on[y * W + x]) return true; return false; }; x0 = Math.round(x0); x1 = Math.round(x1); while (x0 < x1 && !ink(x0)) x0++; while (x1 > x0 && !ink(x1 - 1)) x1--;
      if (x1 - x0 < 3) return; let y0 = g.y1, y1 = g.y0; for (let y = g.y0; y < g.y1; y++) for (let x = x0; x < x1; x++) if (on[y * W + x]) { y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
      chords.push({ t: c.t, p: Math.min(...r.slice(c.i, c.i + c.n).map(q => q.p)), x0, x1, y0, y1, h: g.h, a, label: p.label });
    });
  }
  // 一整行看：同一行大多是別的字，就不是和弦行；字的大小和其他和弦差太多也不算
  const hs = chords.map(c => c.h).sort((a, b) => a - b), mid = hs[hs.length >> 1] || 1;
  // 浮水印的字比較淡；單獨一個字又沒把握、右邊還緊接著別的字的，是單字的開頭
  for (const c of chords) { let a = 255, b = 0; for (let y = c.y0; y < c.y1; y++) for (let x = c.x0; x < c.x1; x++) { const v = lum[y * W + x]; a = Math.min(a, v); b = Math.max(b, v); } c.k = b - a; } const ks = chords.map(c => c.k).sort((a, b) => a - b), kmid = ks[ks.length >> 1];
  const stub = c => c.t.length === 1 && c.p < .85 && c.a.s.length < 3 && all.some(o => !o.ok && o.g.x0 >= c.x1 && o.g.x0 - c.x1 < c.h * .8 && Math.min(o.g.y1, c.y1) - Math.max(o.g.y0, c.y0) > c.h * .5);
  // 左上角「D 4/4」這種調號：最左邊、右邊緊接著一小塊拍號
  const mark = c => /^[A-G][#b]?m?$/.test(c.t) && c.p > .9 && c.y1 < H * .2 && c.x0 < W * .15 && c.h < mid * 2.4 && !all.some(o => o.g.x1 <= c.x0 && Math.abs(o.g.y1 - c.y1) < c.h * .5) && all.some(o => !o.ok && o.g.x0 > c.x1 && o.g.x0 - c.x1 < c.h * 1.8 && o.g.x1 - o.g.x0 < c.h * 1.8 && Math.abs(o.g.y1 - c.y1) < c.h * .6);
  const good = chords.filter(c => {
    if (mark(c)) return true;
    if (!c.label && (c.k < kmid * .6 || stub(c))) return false;
    if (c.label) return c.h < mid * 2.2; if (c.h > mid * (c.p > .9 && c.y1 < H * .2 ? 2.4 : 1.7) || c.h < mid * .6) return false; // 左上角標的調常常比較大
    const side = g => W > H * 1.15 && g.x0 + g.x1 > W, row = all.filter(o => side(o.g) === side(c) && Math.min(o.g.y1, c.y1) - Math.max(o.g.y0, c.y0) > Math.min(o.g.y1 - o.g.y0, c.y1 - c.y0) * .5), no = row.filter(o => !o.ok && /~|[a-z]{2}/.test(o.s)).length, yes = row.filter(o => o.ok).length;
    const sure = row.filter(o => o.ok && o.r.every(q => q.p > .8)).length; return no <= yes * (sure > 1 ? 2.5 : 1.2) && (c.p > .5 || yes > 1);
  });
  // 字的大小和基準線：重畫和弦時要用。有斜線、括號的字會往下掉，改看同一行其他和弦
  const med = l => l.sort((a, b) => a - b)[l.length >> 1], plain = good.filter(c => /^[A-G]m?$/.test(c.t)).map(c => c.y1 - c.y0), cap = plain.length ? med(plain) : (med(good.map(c => c.y1 - c.y0)) || 0) * .8, low = c => /[/(jg]/.test(c.t);
  for (const c of good) { const near = good.filter(o => !low(o) && Math.abs(o.y1 - c.y1) < cap * .6).map(o => o.y1); c.base = low(c) ? near.length ? med(near) : Math.round(c.y1 - cap * .15) : c.y1; }
  const { five, six } = staves(soft, W, H), dig = all.filter(a => /^[-0-7().]*[0-7][-0-7().]*$/.test(a.s)).length;
  return { kind: five >= 2 ? '五線譜' : dig > 25 && dig > good.length ? '簡譜' : '吉他譜', five, six, dig, cap, list: good.map(c => ({ base: c.base, t: c.t, p: c.p, x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1, label: c.label })), all };
}
// 手動加和弦用：把整頁的字塊都給出去，點到哪一塊再讀那一塊
export function blocksOf(rgba, W, H) {
  const lum = new Float32Array(W * H); for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = rgba[j] * .3 + rgba[j + 1] * .59 + rgba[j + 2] * .11;
  return segments(lum, W, H, Math.min(W, H * .8)).seg.map(g => Object.assign(g, { src: { lum, W, H } }));
}
export const guess = g => { const s = read(g.src.lum, g.src.W, g.src.H, g).map(x => x.c).join('').match(new RegExp(NAME)); return s ? s[0] : ''; };
