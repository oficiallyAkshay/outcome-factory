// Scene 3: The studio. One desk, one lamp. You say what you want, the dark floor lights up desk by desk, and you keep to your own.
(function () {
  const root = document.querySelector('.vision3'); if (!root) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NS = 'http://www.w3.org/2000/svg';
  let token = 0;
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); if (c) e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const sv = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); p.appendChild(e); return e; };
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = p => p * p * (3 - 2 * p);
  const back = p => { p = clamp(p); const c1 = 1.9, c3 = c1 + 1; return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2); }; // out-back, small overshoot
  const mix = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
  const WARM = [255, 217, 160], AMBER = [238, 160, 60], GREEN = [143, 208, 142];

  const OX = 496, OY = 82, HW = 96, HH = 37, TH = 8;
  const P = (i, j) => [OX + (i - j) * HW, OY + (i + j) * HH];
  const off = (du, dv) => [(du - dv) * HW, (du + dv) * HH];
  const ME = [2, 4];
  const NAMES = [[3, 3, 'the levels'], [4, 4, 'the art'], [2, 2, 'the sound'], [4, 2, 'the store page'], [5, 3, 'the trailer'], [3, 1, 'the testers'], [6, 4, 'the fixes'],
    [5, 1, 'the screenshots'], [6, 2, 'the website'], [7, 3, 'the launch'], [4, 0, 'the words'], [0, 2, 'the ads'], [0, 0, 'the press'], [6, 0, 'the price']];
  const PRICE = 13;
  // timeline (seconds)
  const T = { say: 3.2, brk: 4.9, dep0: 5.0, gap: .27, amber: 13.0, thr: 13.3, in0: 14.2, in1: 15.3, tick: 15.5, out0: 15.9, out1: 17.0, warm: 17.1, g0: 17.6, gg: .2, fin: 21.6, fade: 24.8, END: 25.7 };
  const caps = [[.4, 'It is late. You have one idea and one pair of hands.'], [5.1, 'Now every part of it has a desk.'], [9.8, 'They all work at once. You keep working on one thing.'], [13.1, 'When one needs you, it comes to your desk.'], [21.5, 'Your taste, at full scale.']];

  let stage, fit, world, cap, S;
  function build() {
    root.innerHTML = '';
    stage = mk('v3-stage', root); fit = mk('v3-fit', stage); world = mk('v3-world', fit); cap = mk('v3-cap', root);
    stage.setAttribute('role', 'img'); stage.setAttribute('aria-label', 'An animation: one person at one lamp-lit desk says what they want, a dark studio floor lights up desk by desk, and they keep working on the one thing that is theirs.');
    const back_ = sv('svg', { class: 'v3-svg v3-back', viewBox: '0 0 1280 560' }, world);
    // all desks, drawn back to front
    const cells = []; for (let i = 0; i < 8; i++) for (let j = 0; j < 5; j++) cells.push([i, j]);
    cells.sort((a, b) => (a[0] + a[1]) - (b[0] + b[1]));
    const lit = {}; NAMES.forEach((n, k) => lit[n[0] + ',' + n[1]] = k); lit[ME.join(',')] = -1;
    const desks = [];
    cells.forEach(([i, j]) => {
      const [cx, cy] = P(i, j), key = i + ',' + j, g = sv('g', {}, back_);
      const pt = (x, y) => x + ',' + y;
      const [dx1, dy1] = off(.32, -.32), [dx2, dy2] = off(.32, .32), hw = dx1, hh = dy2;
      sv('polygon', { points: [pt(cx - hw, cy), pt(cx, cy + hh), pt(cx, cy + hh + TH), pt(cx - hw, cy + TH)].join(' '), fill: ofc('0b0b0b') }, g);
      sv('polygon', { points: [pt(cx, cy + hh), pt(cx + hw, cy), pt(cx + hw, cy + TH), pt(cx, cy + hh + TH)].join(' '), fill: ofc('080808') }, g);
      const top = [pt(cx, cy - hh), pt(cx + hw, cy), pt(cx, cy + hh), pt(cx - hw, cy)].join(' ');
      sv('polygon', { points: top, fill: ofc('121212'), stroke: ofc('1e1d1a'), 'stroke-width': 1 }, g);
      if (key in lit) { const tint = sv('polygon', { points: top, fill: ofc('ffd9a0'), opacity: 0 }, g); desks.push({ i, j, cx, cy, k: lit[key], tint }); }
    });
    desks.sort((a, b) => a.k - b.k);
    const front = sv('svg', { class: 'v3-svg v3-front', viewBox: '0 0 1280 560' }, world);
    const defs = sv('defs', {}, front), f = sv('filter', { id: 'v3b', x: '-20%', y: '-200%', width: '140%', height: '500%' }, defs); sv('feGaussianBlur', { stdDeviation: 4 }, f);
    const thrG = sv('path', { stroke: ofc('eea03c'), 'stroke-width': 7, fill: 'none', opacity: 0, filter: 'url(#v3b)', pathLength: 1, 'stroke-linecap': 'round' }, front);
    const thr = sv('path', { stroke: ofc('ffd9a0'), 'stroke-width': 1.6, fill: 'none', opacity: 0, pathLength: 1, 'stroke-linecap': 'round' }, front);
    desks.forEach(d => {
      const me = d.k < 0, n = me ? null : NAMES[d.k];
      d.dx = 0; d.sy = d.cy - 2;
      const c = [[-.17, -.12], [.17, -.12], [.17, .12], [-.17, .12]].map(([u, v]) => { const o = off(u, v); return (d.cx + o[0]) + ',' + (d.sy + o[1]); }).join(' ');
      d.sheet = sv('polygon', { points: c, fill: ofc('e9e2d0'), opacity: 0, stroke: ofc('ffd9a0'), 'stroke-width': .8 }, front);
      d.lines = [-.07, -.023, .023, .07].map(v => { const a = off(-.12, v), b = off(.12, v); const l = sv('line', { x1: d.cx + a[0], y1: d.sy + a[1], x2: d.cx + a[0], y2: d.sy + a[1], stroke: ofc('6b6458'), 'stroke-width': 1.3, 'stroke-linecap': 'round' }, front); l.ax = d.cx + a[0]; l.ay = d.sy + a[1]; l.bx = d.cx + b[0]; l.by = d.sy + b[1]; return l; });
      const lp = off(-.27, -.27); d.lamp = sv('circle', { cx: d.cx + lp[0], cy: d.cy + lp[1] - 5, r: 3, fill: ofc('ffd9a0'), opacity: 0 }, front);
      d.pool = mk('v3-glow', world); d.tight = mk('v3-glow', world);
      d.pool.style.cssText += `left:${d.cx - 210}px;top:${d.cy - 105}px;width:420px;height:210px`; d.tight.style.cssText += `left:${d.cx - 100}px;top:${d.cy - 62}px;width:200px;height:110px`;
      d.rate = 1 + (d.k * 0.37 % 1.4); d.ph = d.k * 1.7; d.speed = 5 + (d.k * 1.3 % 5);
      if (me) { d.on = .4; d.arr = .4 + 1.2; d.lab = mk('v3-lab', world, 'you'); d.lab.style.left = d.cx + 'px'; d.lab.style.top = (d.cy + 36) + 'px'; d.lab.style.color = 'rgba(244,236,220,.9)'; d.lab.style.opacity = 0; }
      else { d.lab = mk('v3-lab', world, n[2]); d.lab.style.left = d.cx + 'px'; d.lab.style.top = (d.cy + 36) + 'px'; }
    });
    const me = desks[0], by = {}; desks.forEach(d => by[d.k] = d);
    // flights
    const fl = [];
    for (let k = 0; k < NAMES.length; k++) {
      const d = by[k], dist = Math.hypot(d.cx - me.cx, d.cy - me.cy), dur = .75 + dist / 900, dep = T.dep0 + k * T.gap;
      d.dep = dep; d.dur = dur; d.arr = dep + dur; d.dist = dist;
      const r = sv('rect', { x: -11, y: -7.5, width: 22, height: 15, rx: 2, fill: ofc('f1ead8'), opacity: 0 }, front); r.style.filter = 'drop-shadow(0 0 6px rgba(255,217,160,.85))';
      fl.push(r);
    }
    // green wave: far to near
    desks.filter(d => d.k >= 0).sort((a, b) => b.dist - a.dist).forEach((d, r) => d.green = T.g0 + r * T.gg);
    const slide = sv('rect', { x: -11, y: -7.5, width: 22, height: 15, rx: 2, fill: ofc('f6d9a8'), opacity: 0 }, front); slide.style.filter = 'drop-shadow(0 0 7px rgba(238,160,60,.9))';
    const tick = sv('path', { d: 'M-8 0 L-2 6 L9 -7', stroke: ofc('8fd08e'), 'stroke-width': 3, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', pathLength: 1, opacity: 0 }, front);
    // spoken line above your desk
    const say = mk('v3-say', world); say.style.left = me.cx + 'px'; say.style.top = (me.cy - 82) + 'px';
    const words = 'Ship the game.'.split(' ').map((w, i, a) => { const s = mk(null, say, w + (i < a.length - 1 ? ' ' : ''), 'span'); return s; });
    mk('v3-vig', stage);
    // thread geometry: price desk to yours, curving along the floor in front
    const pd = by[PRICE], q = { a: [pd.cx, pd.cy + 8], c: [(pd.cx + me.cx) / 2 + 40, 530], b: [me.cx, me.cy + 12] };
    const qd = `M${q.a} Q${q.c} ${q.b}`; thr.setAttribute('d', qd); thrG.setAttribute('d', qd);
    S = { desks, me, by, fl, slide, tick, thr, thrG, q, say, words, capIdx: -1, lastCap: '' };
    sizeFit();
  }
  function sizeFit() { if (!stage) return; const k = Math.min(1, stage.clientWidth / 1280); fit.style.transform = `scale(${k})`; stage.style.height = (560 * k) + 'px'; }
  addEventListener('resize', sizeFit);
  const qpt = (q, p) => { const m = 1 - p; return [m * m * q.a[0] + 2 * m * p * q.c[0] + p * p * q.b[0], m * m * q.a[1] + 2 * m * p * q.c[1] + p * p * q.b[1]]; };
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

  function setCap(txt) { if (S.lastCap === txt) return; S.lastCap = txt; cap.style.opacity = 0; setTimeout(() => { if (S.lastCap === txt) { cap.textContent = txt; cap.style.opacity = 1; } }, 320); }

  function render(t) {
    const { desks, me, by, fl } = S;
    // camera: slow drift
    const cs = 1 + .02 * clamp(t / T.fade), px = -8 * clamp(t / T.fade), py = -3 * clamp(t / T.fade);
    world.style.transform = `translate(${px}px,${py}px) translate(640px,280px) scale(${cs}) translate(-640px,-280px)`;
    stage.style.opacity = clamp(t / .7) * (1 - clamp((t - T.fade) / (T.END - T.fade - .1)));
    for (let c = caps.length - 1; c >= 0; c--) if (t >= caps[c][0]) { setCap(caps[c][1]); break; }
    // spoken line
    const sayIn = clamp((t - T.say) / .9), sayOutBase = t - T.brk, fin = clamp((t - T.fin) / .9);
    S.words.forEach((w, i) => {
      let o = 0, y = 0, b = 0;
      if (t < T.fin) { const p = clamp((sayOutBase - i * .18) / .9); o = sayIn * (1 - p); y = -16 * p; b = 5 * p; if (t < T.say) o = 0; }
      else { if (i === 0) { w.textContent = 'The game '; } o = fin; y = 6 * (1 - ease(fin)); }
      w.style.opacity = o; w.style.transform = `translateY(${y}px)`; w.style.filter = b ? `blur(${b}px)` : '';
    });
    if (t >= T.fin) { S.words[0].textContent = 'The game '; S.words[1].textContent = 'is '; S.words[2].textContent = 'live.'; } else { S.words[0].textContent = 'Ship '; S.words[1].textContent = 'the '; S.words[2].textContent = 'game.'; }
    // price desk amber state
    const pa = clamp((t - T.amber) / .5) * (1 - clamp((t - T.warm) / .8));
    desks.forEach(d => {
      const me_ = d.k < 0, on = me_ ? .4 : d.arr - .1;
      const Lraw = me_ ? ease(clamp((t - .4) / 1.2)) : back((t - on) / .6) * (t >= on ? 1 : 0);
      const L = Math.max(0, Lraw);
      let g = me_ ? 0 : ease(clamp((t - d.green) / 1.2));
      let col = mix(WARM, GREEN, g);
      let amb = d.k === PRICE ? pa : 0;
      col = mix(col, AMBER, amb);
      let blink = d.k === PRICE && pa > 0 ? (.62 + .38 * Math.sin((t - T.amber) * 4.5)) : 1;
      const pulse = L > 0 ? 1 + .09 * Math.sin(t * d.rate + d.ph) * (1 - g * .7) : 1;
      const I = L * blink * pulse;
      d.pool.style.background = `radial-gradient(ellipse at 50% 50%, ${rgba(col, .17 * I)} 0%, ${rgba(col, .07 * I)} 38%, ${rgba(col, 0)} 70%)`;
      d.tight.style.background = `radial-gradient(ellipse at 50% 50%, ${rgba(col, .38 * I)} 0%, ${rgba(col, .15 * I)} 40%, ${rgba(col, 0)} 72%)`;
      d.tint.setAttribute('fill', rgba(col, 1)); d.tint.setAttribute('opacity', (.16 * clamp(I, 0, 1.2)).toFixed(3));
      d.lamp.setAttribute('fill', rgba(mix(col, [255, 255, 255], .45), 1)); d.lamp.setAttribute('opacity', clamp(L * blink, 0, 1));
      d.sheet.setAttribute('opacity', clamp(L * 1.5, 0, 1)); d.sheet.setAttribute('stroke', rgba(col, .8));
      // signs of work: faint lines fill in on a sheet
      let w = me_ ? ((t - 1.6) / 4 % 1 + 1) % 1 : clamp((t - on - .5) / d.speed);
      if (!me_ && g > 0) w = 1;
      if (me_ && t < 1.6) w = 0;
      d.lines.forEach((l, k) => { const p = clamp(w * 4 - k); l.setAttribute('x2', l.ax + (l.bx - l.ax) * p); l.setAttribute('y2', l.ay + (l.by - l.ay) * p); l.setAttribute('opacity', (clamp(L * 2, 0, 1) * (me_ ? .9 : .75)).toFixed(2)); l.setAttribute('stroke', g > .5 ? ofc('5e7d5d') : ofc('6b6458')); });
      // label
      const lo = me_ ? clamp((t - 1.2) / 1.2) : clamp((t - on - .15) / .8);
      d.lab.style.opacity = lo * (me_ ? 1 : (1 - .25 * g));
    });
    // flying sheets
    NAMES.forEach((n, k) => {
      const d = by[k], r = fl[k], p = (t - d.dep) / d.dur;
      if (p <= 0 || p >= 1) { r.setAttribute('opacity', 0); return; }
      const e = ease(p), a = [me.cx, me.cy - 4], b = [d.cx, d.cy - 2], ctl = [(a[0] + b[0]) / 2, Math.min(a[1], b[1]) - 70 - d.dist * .14];
      const m = 1 - e, x = m * m * a[0] + 2 * m * e * ctl[0] + e * e * b[0], y = m * m * a[1] + 2 * m * e * ctl[1] + e * e * b[1];
      const rot = 28 * Math.sin(e * Math.PI * 2 + k) * (1 - e * .6), sc = .85 + .45 * Math.sin(e * Math.PI) - .1 * e;
      r.setAttribute('transform', `translate(${x},${y}) rotate(${rot}) scale(${sc},${sc * (.7 + .3 * Math.abs(Math.cos(e * 6 + k)))})`);
      r.setAttribute('opacity', clamp(p * 6) * clamp((1 - p) * 8));
    });
    // thread, sheet that slides over, the answer
    const th = clamp((t - T.thr) / .9) * (1 - clamp((t - T.out1 - .2) / .9));
    const draw = ease(clamp((t - T.thr) / 1.0));
    [S.thr, S.thrG].forEach((e, i) => { e.setAttribute('stroke-dasharray', '1 1'); e.setAttribute('stroke-dashoffset', (1 - draw).toFixed(3)); e.setAttribute('opacity', (i ? .55 : .95) * th * (.75 + .25 * Math.sin(t * 3))); });
    const pin = clamp((t - T.in0) / (T.in1 - T.in0)), pout = clamp((t - T.out0) / (T.out1 - T.out0));
    let sp = null;
    if (t >= T.in0 && t < T.in1) sp = ease(pin) ; else if (t >= T.in1 && t < T.out0) sp = 1; else if (t >= T.out0 && t < T.out1) sp = 1 - ease(pout);
    if (sp === null) S.slide.setAttribute('opacity', 0);
    else { const [x, y] = qpt(S.q, 1 - sp); S.slide.setAttribute('transform', `translate(${x},${y - 4}) rotate(${-10 * Math.sin(sp * Math.PI)})`); S.slide.setAttribute('opacity', 1); }
    const tk = clamp((t - T.tick) / .4), tkOut = 1 - clamp((t - T.out0 - .5) / .5);
    S.tick.setAttribute('transform', `translate(${me.cx + 44},${me.cy - 30})`); S.tick.setAttribute('stroke-dasharray', '1 1'); S.tick.setAttribute('stroke-dashoffset', (1 - ease(tk)).toFixed(3)); S.tick.setAttribute('opacity', tk > 0 ? tkOut : 0);
  }

  function loop(t) {
    build(); setCap('');
    const t0 = performance.now();
    return new Promise((res, rej) => {
      const tick = now => {
        if (t !== token) return rej(new Error('stop'));
        const s = (now - t0) / 1000;
        render(s);
        if (s >= T.END) return res();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }
  async function run(t) { for (;;) await loop(t); }
  function still() { build(); render(T.fin + 1.5); cap.textContent = 'Your taste, at full scale.'; cap.style.opacity = 1; stage.style.opacity = 1; }
  if (reduced) return still();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on && !window.__v3frozen) { const t = token; run(t).catch(() => {}); }
  }, { threshold: .25 }).observe(root);
  window.__v3 = { render: t => { if (!S) build(); render(t); stage.style.opacity = 1; }, stop: () => { window.__v3frozen = true; token++; } };
})();
