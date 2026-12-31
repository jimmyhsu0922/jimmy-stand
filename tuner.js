/* 調音器：主打「練音感」——先聽標準音、自己調、最後才驗證。聲音只在這台裝置上分析，不錄音、不上傳。 */
export const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const TUNINGS = { // 第 6 弦到第 1 弦（MIDI 音高）
  std: ['標準調音', [40, 45, 50, 55, 59, 64]], half: ['降半音', [39, 44, 49, 54, 58, 63]],
  whole: ['降全音', [38, 43, 48, 53, 57, 62]], dropd: ['Drop D', [38, 45, 50, 55, 59, 64]]
};
export const hz = m => 440 * 2 ** ((m - 69) / 12);
const name = m => NAMES[m % 12];

// YIN 音高偵測，回傳 { f: 頻率, sure: 0~1 }
export function pitch(x, sr, lo = 55, hi = 520) {
  const t0 = Math.max(2, Math.floor(sr / hi)), t1 = Math.ceil(sr / lo), W = Math.min(2800, x.length - t1 - 2), off = x.length - W - t1 - 1, d = new Float32Array(t1 + 2);
  let sum = 0, best = 0, low = 1;
  const c = new Float32Array(t1 + 2).fill(1);
  for (let t = 1; t <= t1 + 1; t++) {
    let s = 0; for (let i = 0; i < W; i++) { const v = x[off + i] - x[off + i + t]; s += v * v; }
    d[t] = s; sum += s; c[t] = sum ? s * t / sum : 1;
  }
  for (let t = t0; t <= t1; t++) if (c[t] < .13 && c[t] <= c[t + 1]) { best = t; low = c[t]; break; }
  if (!best) for (let t = t0; t <= t1; t++) if (c[t] < low) { low = c[t]; best = t; }
  if (!best) return { f: 0, sure: 0 };
  const a = c[best - 1], b = c[best], e = c[best + 1], k = a + e - 2 * b;
  return { f: sr / (best + (k > 0 ? (a - e) / (2 * k) : 0)), sure: 1 - low };
}
const median = a => { const s = [...a].sort((p, q) => p - q), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };

export function makeTuner(root, { el, toast, awake }) {
  const pref = (() => { try { return JSON.parse(localStorage.tuner) || {}; } catch { return {}; } })();
  const st = { mode: pref.mode || 'ear', tune: TUNINGS[pref.tune] ? pref.tune : 'std', s: 0, step: 'listen', round: Array(6).fill(null), done: Array(6).fill(false), res: null, auto: true, live: null };
  const target = i => TUNINGS[st.tune][1][i], no = i => `第 ${6 - i} 弦`;
  root.innerHTML = `
    <div class="tuTop"><span class="grp"><button data-m="ear">練音感</button><button data-m="see">直接調</button></span><select id="tuSel" aria-label="調音方式"></select></div>
    <div id="tuStr"></div>
    <div id="tuCard"><svg id="tuDial" viewBox="0 0 320 178" role="img" aria-label="調音儀錶"></svg><h2 id="tuHead"></h2><p id="tuTip" role="status"></p><div id="tuBtn"></div></div>
    <div id="tuLog"></div>`;
  const $ = id => root.querySelector('#' + id);
  // 儀錶板：正中間是準，左邊太低、右邊太高，一格 10 音分
  const ang = c => Math.max(-50, Math.min(50, c)) * 1.36, at = (deg, rad) => { const t = (deg - 90) * Math.PI / 180; return `${(160 + rad * Math.cos(t)).toFixed(1)} ${(164 + rad * Math.sin(t)).toFixed(1)}`; };
  const arc = (p, q, rad) => `M${at(ang(p), rad)}A${rad} ${rad} 0 0 1 ${at(ang(q), rad)}`;
  $('tuDial').innerHTML = `<path class="dA" d="${arc(-50, 50, 138)}"/><path class="dZ" d="${arc(-5, 5, 138)}"/>` + [-50, -40, -30, -20, -10, 0, 10, 20, 30, 40, 50].map(c => `<path class="dT${c ? '' : ' dM'}" d="M${at(ang(c), c ? 124 : 118)}L${at(ang(c), c % 50 ? 114 : 106)}"/>`).join('')
    + `<text x="${at(ang(-50), 88).split(' ')[0]}" y="${at(ang(-50), 88).split(' ')[1]}">低</text><text x="${at(ang(50), 88).split(' ')[0]}" y="${at(ang(50), 88).split(' ')[1]}">高</text><g class="dN"><path d="M156 164L159 38Q160 34 161 38L164 164z"/><circle cx="160" cy="164" r="9"/></g>`;
  for (const k in TUNINGS) $('tuSel').append(new Option(TUNINGS[k][0], k));
  $('tuSel').value = st.tune;
  $('tuSel').onchange = () => { st.tune = $('tuSel').value; keep(); restart(); };
  root.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { if (st.mode === b.dataset.m) return; st.mode = b.dataset.m; keep(); restart(); });
  const keep = () => { localStorage.tuner = JSON.stringify({ mode: st.mode, tune: st.tune }); };

  /* 發出標準音：用泛音疊出撥弦的聲音，手機小喇叭也聽得到低音弦 */
  let ac, out, src, quietTill = 0; const tones = new Map();
  function audio() { if (!ac) { ac = new (window.AudioContext || window.webkitAudioContext)(); out = ac.createDynamicsCompressor(); out.connect(ac.destination); } ac.resume(); return ac; }
  function tone(m) {
    const a = audio(), sr = a.sampleRate, f = hz(m), key = m; if (tones.has(key)) return tones.get(key);
    const n = Math.round(sr * 4.5), b = a.createBuffer(1, n, sr), y = b.getChannelData(0);
    for (let k = 1; k <= 26 && k * f < 6500; k++) {
      const amp = Math.abs(Math.sin(k * Math.PI * .19)) / k ** .85, w = 2 * Math.PI * k * f / sr, c = 2 * Math.cos(w), dec = Math.exp(-(.62 + .2 * k) / sr); let s1 = 0, s2 = -Math.sin(w), g = amp;
      for (let i = 0; i < n; i++) { const s = c * s1 - s2; s2 = s1; s1 = s; y[i] += s2 * g; g *= dec; }
    }
    let top = 0; for (const v of y) top = Math.max(top, Math.abs(v));
    for (let i = 0; i < n; i++) y[i] *= .85 / top * Math.min(1, i / (sr * .004)) * Math.min(1, (n - i) / (sr * .3));
    tones.set(key, b); return b;
  }
  function hush() { try { src?.stop(); } catch {} src = null; root.querySelectorAll('.ring').forEach(b => b.classList.remove('ring')); }
  function play(i) {
    hush(); const b = tone(target(i)), me = src = ac.createBufferSource(); me.buffer = b; me.connect(out); me.start(); quietTill = Date.now() + 3200;
    const k = $('tuStr').children[i]; k.classList.add('ring'); me.onended = () => { if (src === me) hush(); }; setTimeout(() => k.classList.remove('ring'), 2600);
  }

  /* 麥克風 */
  let mic = null, micJob = null, timer = 0;
  async function openMic() {
    if (mic) return mic; if (micJob) return micJob;
    micJob = (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const a = audio(), s = a.createMediaStreamSource(stream), hp = a.createBiquadFilter(), lp = a.createBiquadFilter(), an = a.createAnalyser();
      hp.type = 'highpass'; hp.frequency.value = 55; lp.type = 'lowpass'; lp.frequency.value = 700; an.fftSize = 8192; s.connect(hp).connect(lp).connect(an);
      return { stream, an, s, buf: new Float32Array(8192), half: new Float32Array(4096) };
    })();
    try { mic = await micJob; } finally { micJob = null; } return mic;
  }
  function closeMic() { clearInterval(timer); timer = 0; if (mic) { mic.stream.getTracks().forEach(t => t.stop()); mic.s.disconnect(); mic = null; } }
  function micError(e) {
    console.warn(e); gauge(); say('–', e?.name === 'NotAllowedError' ? '請到網站設定允許麥克風' : e?.name === 'NotFoundError' ? '找不到麥克風' : '麥克風被別的 App 用著');
    buttons(...(st.mode === 'ear' ? [['返回', () => go('listen')]] : []), ['再試一次', () => st.mode === 'ear' ? verify() : watch(), 'main']);
  }
  // 每 60 毫秒聽一次；cb 收到 { c: 跟 m 差幾音分, m: 最接近的弦, near: 聽到的音 } 或 null（太小聲）
  function listen(cb) {
    clearInterval(timer);
    timer = setInterval(() => {
      if (!mic || Date.now() < quietTill) return; mic.an.getFloatTimeDomainData(mic.buf);
      let e = 0; for (let i = 0; i < 4096; i++) { const v = mic.half[i] = (mic.buf[2 * i] + mic.buf[2 * i + 1]) / 2; if (i > 2047) e += v * v; } // 取一半的點，手機比較省力
      if (Math.sqrt(e / 2048) < .002) return cb(null);
      const p = pitch(mic.half, ac.sampleRate / 2); if (p.sure < .86) return cb(null);
      cb(69 + 12 * Math.log2(p.f / 440));
    }, 60);
  }

  /* 畫面 */
  function buttons(...list) { $('tuBtn').replaceChildren(...list.map(([t, f, c]) => { const b = el('button', c || '', t); b.onclick = f; return b; })); }
  function say(h, tip = '') { $('tuHead').textContent = h; $('tuTip').textContent = tip; }
  function gauge(c) { // undefined：還沒驗證，不給看；null：在等聲音
    const g = $('tuDial'), ok = c != null && Math.abs(c) <= 5; g.classList.toggle('blind', c === undefined); g.classList.toggle('off', c == null);
    $('tuCard').classList.toggle('ok', ok); g.classList.toggle('gone', st.step === 'end'); g.querySelector('.dN').style.transform = `rotate(${c == null ? 0 : ang(c)}deg)`;
    g.setAttribute('aria-label', c == null ? '調音儀錶' : ok ? '準了' : c > 0 ? '太高' : '太低');
  }
  const short = c => Math.abs(c) <= 5 ? '準' : c > 150 ? '太緊了，先放鬆' : `${c > 0 ? '高' : '低'} ${Math.abs(Math.round(c))}`;
  function strings() {
    $('tuStr').replaceChildren(...TUNINGS[st.tune][1].map((m, i) => {
      const b = el('button', 'str', name(m)), on = st.mode === 'ear' ? st.s === i && st.step !== 'end' : !st.auto && st.s === i || st.auto && st.live === i;
      b.setAttribute('aria-pressed', on); b.setAttribute('aria-label', `${no(i)}，${name(m)}${st.done[i] ? '，已調準' : ''}`); if (st.done[i]) b.classList.add('done');
      b.onclick = () => { if (st.mode === 'ear') { st.s = i; go('listen'); play(i); } else { if (!st.auto && st.s === i) st.auto = true; else { st.auto = false; st.s = i; play(i); } st.live = null; strings(); watchText(); } };
      return b;
    }));
  }
  /* 練音感：聽 → 自己調 → 驗證 */
  function go(step) {
    st.step = step; clearInterval(timer); gauge(); strings(); const i = st.s;
    if (step === 'listen') { closeMic(); say(name(target(i))); buttons(['▶ 聽', () => play(i), 'big'], ['驗證', verify, 'main']); }
    if (step === 'result') {
      const c = st.res, nx = nextOne(), ok = Math.abs(c) <= 5; gauge(c); say(name(target(i)), short(c));
      const again = ['重調', () => { go('listen'); play(i); }, ok ? '' : 'main'], see = ['看指針', help], next = nx < 0 ? ['成績', finish, ok ? 'main' : ''] : ['下一弦', () => { st.s = nx; go('listen'); play(nx); }, ok ? 'main' : ''];
      ok ? buttons(again, next) : buttons(see, again, next);
    }
  }
  const nextOne = () => { for (let k = 1; k <= 6; k++) { const j = (st.s + k) % 6; if (st.round[j] == null) return j; } return -1; };
  let ticket = 0;
  async function verify() {
    hush(); quietTill = 0; const my = ++ticket, i = st.s; st.step = 'verify'; clearInterval(timer); gauge(null); say(name(target(i)), '⋯'); buttons(['取消', () => { ticket++; go('listen'); }]);
    try { await openMic(); } catch (e) { if (my === ticket) micError(e); return; }
    if (my !== ticket || !alive) return closeMic();
    say(name(target(i)), '撥弦'); quietTill = Date.now() + 350; // 等標準音的尾音過去
    let got = [], first = 0, wrong = 0; const began = Date.now();
    listen(m => {
      if (my !== ticket) return;
      if (Date.now() - began > 14000) { clearInterval(timer); closeMic(); gauge(); say(name(target(i)), '沒聽到，靠近一點再撥'); return buttons(['聽', () => { go('listen'); play(i); }], ['再驗證', verify, 'main']); }
      if (m == null) { if (got.length < 4) { got = []; first = 0; } return; }
      const c = (m - target(i)) * 100;
      if (Math.abs(c) > 350) { if (++wrong > 9) { wrong = 0; got = []; first = 0; $('tuTip').textContent = `這是 ${name(Math.round(m))}，要撥${no(i)}`; } return; }
      first ||= Date.now(); if (Date.now() - first < 220) return; // 剛撥下去的瞬間音會偏高，跳過
      got.push(c); if (got.length > 12) got.shift();
      if (got.length >= 9 && Math.max(...got.slice(-9)) - Math.min(...got.slice(-9)) < 14) {
        clearInterval(timer); closeMic(); st.res = median(got.slice(-9)); st.round[i] ??= st.res; if (Math.abs(st.res) <= 5) st.done[i] = true; navigator.vibrate?.(20); go('result');
      }
    });
  }
  async function help() { // 耳朵調不到時，才打開指針
    const my = ++ticket, i = st.s; hush(); st.step = 'help'; gauge(null); say(name(target(i)), '⋯'); buttons();
    try { await openMic(); } catch (e) { if (my === ticket) micError(e); return; } if (my !== ticket || !alive) return closeMic();
    say(name(target(i)), '撥弦');
    const nx = nextOne(), leave = f => () => { ticket++; closeMic(); f(); }; buttons(['用耳朵', leave(() => { go('listen'); play(i); })], [nx < 0 ? '成績' : '下一弦', leave(nx < 0 ? finish : () => { st.s = nx; go('listen'); play(nx); }), 'main']);
    needle(() => i);
  }
  function needle(pick) { // 即時指針，取最近幾次的中間值，才不會亂跳
    let q = [], at = -1, miss = 0, good = 0;
    listen(m => {
      if (m == null) { if (++miss > 25) { q = []; gauge(null); } return; } miss = 0;
      const i = pick(m); if (i !== at) { at = i; q = []; good = 0; } const c = (m - target(i)) * 100; if (Math.abs(c) > 600) return; q.push(c); if (q.length > 5) q.shift(); const v = median(q); gauge(v); $('tuTip').textContent = short(v);
      if (Math.abs(v) <= 5 ? ++good === 6 : (good = 0)) { if (!st.done[i]) { st.done[i] = true; navigator.vibrate?.(20); strings(); } }
    });
  }

  /* 成績 */
  const load = () => { try { return JSON.parse(localStorage.ear) || []; } catch { return []; } }, avg = a => a.reduce((p, c) => p + Math.abs(c), 0) / a.length;
  function finish() {
    closeMic(); const all = load(), last = all[all.length - 1], a = avg(st.round);
    all.push({ t: Date.now(), c: st.round.map(c => Math.round(c)) }); localStorage.ear = JSON.stringify(all.slice(-60)); st.step = 'end'; gauge(a <= 5 ? 0 : undefined); strings();
    say(`平均差 ${Math.round(a)}`, last ? (b => a < b - .5 ? `比上次進步 ${Math.max(1, Math.round(b - a))}` : `上次 ${Math.round(b)}`)(avg(last.c)) : '');
    buttons(['再練一輪', restart, 'main']); log();
  }
  function log() {
    const all = load().slice(-14), box = $('tuLog'); box.replaceChildren(); if (st.step !== 'end' || st.mode !== 'ear' || all.length < 2) return;
    const top = Math.max(20, ...all.map(r => avg(r.c))), bars = el('div', 'tuBars'); bars.setAttribute('role', 'img'); bars.setAttribute('aria-label', '最近幾次的平均誤差：' + all.map(r => Math.round(avg(r.c))).join('、') + ' 音分');
    bars.append(...all.map(r => { const v = avg(r.c), d = el('div'), i = el('i'); i.style.height = Math.max(4, v / top * 64) + 'px'; d.append(el('small', '', Math.round(v)), i); return d; }));
    box.append(bars);
  }

  /* 直接調 */
  function watchText() { say(st.auto ? '–' : name(target(st.s)), '撥弦'); gauge(null); }
  async function watch() {
    const my = ++ticket; say('–', '⋯'); buttons(); gauge(null); try { await openMic(); } catch (e) { if (my === ticket) micError(e); return; } if (my !== ticket || !alive) return closeMic();
    watchText(); needle(m => {
      if (!st.auto) return st.s; const T = TUNINGS[st.tune][1]; let b = 0; T.forEach((t, i) => { if (Math.abs(t - m) < Math.abs(T[b] - m)) b = i; });
      if (st.live !== b) { st.live = b; strings(); $('tuHead').textContent = name(T[b]); } return b;
    });
  }
  function restart() {
    ticket++; hush(); closeMic(); Object.assign(st, { s: 0, round: Array(6).fill(null), done: Array(6).fill(false), res: null, auto: true, live: null });
    root.querySelectorAll('[data-m]').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === st.mode)); log();
    st.step = 'listen'; log(); if (st.mode === 'ear') go('listen'); else { strings(); watch(); }
  }
  let alive = false;
  return {
    show() { alive = true; awake(true); if (st.mode === 'ear' && st.step !== 'end' && st.round.some(r => r != null)) { go('listen'); log(); } else restart(); },
    hide() { alive = false; ticket++; hush(); closeMic(); awake(false); }
  };
}
