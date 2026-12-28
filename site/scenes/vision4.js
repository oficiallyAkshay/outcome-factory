// Story 4: the night road. A pure function of loop time t drives everything.
(function () {
  const host = document.querySelector('.vision4'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NS = 'http://www.w3.org/2000/svg';
  const el = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a || {}) e.setAttribute(k, a[k]); if (p) p.appendChild(e); return e; };
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const lerp = (a, b, k) => a + (b - a) * k;
  const eio = x => (x = clamp(x), x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const eout = x => 1 - Math.pow(1 - clamp(x), 3);
  const ss = (a, b, x) => eio((x - a) / (b - a));
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const mix = (a, b, k) => { const A = hex(a), B = hex(b); return 'rgb(' + A.map((v, i) => Math.round(lerp(v, B[i], k))).join(',') + ')'; };

  host.innerHTML = '';
  const stage = document.createElement('div'); stage.className = 'v4-stage';
  const tilt = document.createElement('div'); tilt.className = 'v4-tilt';
  const dawn = document.createElement('div'); dawn.className = 'v4-dawn';
  const cap = document.createElement('div'); cap.className = 'v4-cap';
  stage.append(tilt, dawn); host.append(stage, cap);

  const svg = el('svg', { viewBox: '0 0 1240 520', preserveAspectRatio: 'xMidYMid meet' }); tilt.appendChild(svg);
  const defs = el('defs', {}, svg);
  const f6 = el('filter', { id: 'v4b6', x: '-20%', y: '-20%', width: '140%', height: '140%' }, defs); el('feGaussianBlur', { stdDeviation: 6 }, f6);
  const f14 = el('filter', { id: 'v4b14', x: '-50%', y: '-50%', width: '200%', height: '200%' }, defs); el('feGaussianBlur', { stdDeviation: 14 }, f14);
  const f3 = el('filter', { id: 'v4b3', x: '-50%', y: '-50%', width: '200%', height: '200%' }, defs); el('feGaussianBlur', { stdDeviation: 3 }, f3);
  const cg = el('linearGradient', { id: 'v4cone', x1: 0, y1: 0, x2: 1, y2: 0 }, defs);
  el('stop', { offset: 0, 'stop-color': ofc('ffe2a8'), 'stop-opacity': .95 }, cg); el('stop', { offset: 1, 'stop-color': ofc('ffb85c'), 'stop-opacity': 0 }, cg);
  const rg = el('radialGradient', { id: 'v4rg' }, defs);
  el('stop', { offset: 0, 'stop-color': '#fff' }, rg); el('stop', { offset: .55, 'stop-color': '#fff' }, rg); el('stop', { offset: 1, 'stop-color': '#000' }, rg);
  const mask = el('mask', { id: 'v4m', maskUnits: 'userSpaceOnUse', x: -400, y: -400, width: 2100, height: 1300 }, defs);
  const mc = el('circle', { cx: 130, cy: 270, r: 150, fill: 'url(#v4rg)' }, mask);
  const lg = el('radialGradient', { id: 'v4lake' }, defs);
  el('stop', { offset: 0, 'stop-color': ofc('0d2230') }, lg); el('stop', { offset: 1, 'stop-color': ofc('07121b') }, lg);

  // terrain contours
  const ct = el('g', { fill: 'none', id: 'v4ct' }, defs);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  [[130, 120], [330, 440], [520, 100], [770, 150], [960, 440], [1110, 110], [250, 230], [1180, 380], [60, 470]].forEach(([cx, cy]) => {
    const p1 = rnd() * 6, p2 = rnd() * 6;
    for (let k = 1; k <= 7; k++) {
      let d = '';
      for (let i = 0; i <= 72; i++) {
        const a = i / 72 * Math.PI * 2, r = k * 27 * (1 + .13 * Math.sin(3 * a + p1) + .07 * Math.sin(5 * a + p2));
        d += (i ? 'L' : 'M') + (cx + Math.cos(a) * r * 1.35).toFixed(1) + ' ' + (cy + Math.sin(a) * r * .8).toFixed(1);
      }
      el('path', { d: d + 'Z' }, ct);
    }
  });
  el('use', { href: '#v4ct', stroke: ofc('141310'), 'stroke-width': 1 }, svg);
  const litCt = el('g', { mask: 'url(#v4m)' }, svg); el('use', { href: '#v4ct', stroke: ofc('2f2a1d'), 'stroke-width': 1.1 }, litCt);

  // lake
  const lake = el('path', { fill: 'url(#v4lake)', stroke: ofc('1d3a4c'), 'stroke-width': 1.2, opacity: 0, d: 'M560 392 C560 352 620 336 690 338 C770 336 835 352 832 388 C830 424 770 436 690 434 C610 436 560 428 560 392Z' }, svg);
  const lakeGlow = el('path', { fill: 'none', stroke: ofc('6fb4d0'), 'stroke-width': 1, opacity: 0, d: lake.getAttribute('d') }, svg);

  // roads
  const T = 'M60 270 L250 270 ';
  const roads = [
    { d: T + 'C330 270 340 120 440 110 C540 100 600 70 700 90 C820 112 900 80 960 130 C1020 180 1080 250 1150 260' },
    { d: T + 'C330 270 380 200 470 210 C560 220 620 200 700 215 C780 230 880 200 960 215 C1040 230 1100 255 1150 260' },
    { d: T + 'C450 275 600 250 760 255 C900 260 1000 270 1150 260' },
    { d: T + 'C320 270 340 442 440 452 C540 462 560 495 700 495 C820 495 980 445,1050 360 C1090 310 1120 275 1150 260' }
  ];
  const gGlow = el('g', { style: 'mix-blend-mode:screen', filter: 'url(#v4b6)' }, svg);
  const gLine = el('g', {}, svg);
  roads.forEach(r => {
    r.glow = el('path', { d: r.d, fill: 'none', 'stroke-width': 11, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, gGlow);
    r.line = el('path', { d: r.d, fill: 'none', 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, gLine);
    r.L = r.line.getTotalLength();
    r.tab = []; for (let i = 0; i <= 500; i++) { const l = r.L * i / 500, p = r.line.getPointAtLength(l); r.tab.push([l, p.x, p.y]); }
    r.lenAtX = x => { for (const s of r.tab) if (s[1] >= x) return s[0]; return r.L; };
    r.near = (x, y) => { let b = r.tab[0], bd = 1e9; for (const s of r.tab) { const d = (s[1] - x) ** 2 + (s[2] - y) ** 2; if (d < bd) { bd = d; b = s; } } return b[0]; };
    r.head = el('circle', { r: 5, fill: ofc('fff4d6'), opacity: 0 }, null);
  });
  const heads = el('g', { style: 'mix-blend-mode:screen', filter: 'url(#v4b3)' }, svg);
  roads.forEach(r => heads.appendChild(r.head));

  // waypoints
  const WP = [
    [0, 440, 110, 0, -20, 'the levels'], [0, 700, 90, 0, -20, 'the art'], [0, 960, 130, 6, -20, 'the polish'],
    [1, 470, 210, 0, -20, 'the build'], [1, 700, 215, 0, -20, 'the trailer'],
    [2, 520, 262, 0, 28, 'the sound'], [2, 860, 258, 0, 28, 'the store page'],
    [3, 440, 450, 0, -22, 'the price'], [3, 700, 495, 0, -22, 'the testers'], [3, 1050, 360, -14, 6, 'the launch']
  ].map(([ri, x, y, dx, dy, name]) => {
    const r = roads[ri], len = r.near(x, y), p = r.line.getPointAtLength(len);
    const g = el('g', { class: 'v4-wp', opacity: 0 }, svg);
    const halo = el('circle', { class: 'v4-halo', cx: p.x, cy: p.y, r: 12 }, g); el('circle', { class: 'v4-dot', cx: p.x, cy: p.y, r: 5 }, g);
    const t = el('text', { class: 'v4-lab', x: p.x + dx, y: p.y + dy, 'text-anchor': dx < 0 ? 'end' : 'middle' }, g); t.textContent = name;
    return { r, ri, len, x: p.x, y: p.y, g, halo, name, state: '' };
  });
  const price = WP.find(w => w.name === 'the price');

  // destination
  const D = { x: 1150, y: 260 };
  const dest = el('g', { opacity: 0 }, svg);
  const dHalo = el('circle', { cx: D.x, cy: D.y, r: 22, fill: ofc('ffd88a'), filter: 'url(#v4b14)', opacity: .6 }, dest);
  const dBloom = el('circle', { cx: D.x, cy: D.y, r: 30, fill: ofc('eaffe6'), filter: 'url(#v4b14)', opacity: 0 }, dest);
  const dCore = el('circle', { cx: D.x, cy: D.y, r: 7, fill: ofc('fff4d6') }, dest);
  const dTxt = el('text', { class: 'v4-end', x: D.x - 4, y: D.y - 38, 'text-anchor': 'middle' }, dest); dTxt.textContent = 'The game is live';

  // lights
  const gL = el('g', { class: 'v4-lights' }, svg);
  const price0 = price.len / price.r.L; // fraction along its road
  const M = 6.3, PAUSE = 2.6, TS = 8.8;
  const spec = [
    { ri: 0, ts: 8.8, te: 17.3 }, { ri: 0, ts: 9.5, te: 17.5 },
    { ri: 1, ts: 8.8, te: 17.1 }, { ri: 1, ts: 9.6, te: 17.6 },
    { ri: 2, ts: 8.8, te: 17.4, f0: .12 },
    { ri: 3, ts: 8.8, te: 8.8 + M + PAUSE, lead: true }
  ];
  const TP1 = TS + price0 * M, TP2 = TP1 + PAUSE, TGREEN = TP1 + 1.7;
  const lights = spec.map(s => {
    const r = roads[s.ri];
    s.trail = el('path', { d: r.d, fill: 'none', stroke: ofc('ffcf70'), 'stroke-width': 3.4, 'stroke-linecap': 'round', opacity: 0 }, gL);
    s.dot = el('circle', { r: 4.8, fill: ofc('fff0c4'), opacity: 0 }, gL);
    return s;
  });
  const lightP = (s, t) => {
    if (s.lead) return t < TP1 ? (t - s.ts) / M : t < TP2 ? price0 : (t - TP2) / M + price0;
    return lerp(s.f0 || 0, 1, clamp((t - s.ts) / (s.te - s.ts)));
  };

  // amber beam
  const beam = el('line', { stroke: 'var(--of-amber)', 'stroke-width': 4, 'stroke-linecap': 'round', opacity: 0, filter: 'url(#v4b3)' }, svg);
  const beam2 = el('line', { stroke: ofc('ffd08a'), 'stroke-width': 1.8, 'stroke-linecap': 'round', opacity: 0 }, svg);

  // car with headlights
  const car = el('g', {}, svg);
  const coneG = el('g', { style: 'mix-blend-mode:screen' }, car);
  const cone = el('path', { d: 'M0 0 L150 -42 Q166 0 150 42 Z', fill: 'url(#v4cone)', filter: 'url(#v4b3)' }, coneG);
  const carDot = el('circle', { r: 6, fill: ofc('fff6dc') }, car);
  el('circle', { r: 12, fill: ofc('ffd88a'), opacity: .35, filter: 'url(#v4b6)' }, car);
  const carRoad = roads[2];

  const CAPS = [[0.4, 'Most work is done by headlights: one step visible.'], [3.6, 'Now see the whole road, ten turns ahead.'], [8.8, 'Every road gets driven at once. You drive one.'], [TP1 - .2, 'One turn needed you. Only that one.'], [17.2, 'Plan ten steps ahead. Arrive.']];
  let capI = -2;
  function setCap(i) {
    if (i === capI) return; capI = i;
    cap.style.opacity = 0;
    setTimeout(() => { if (capI === i) { cap.textContent = i >= 0 ? CAPS[i][1] : ''; cap.style.opacity = i >= 0 ? 1 : 0; } }, reduced ? 0 : 300);
  }

  const FADE0 = 22.6, END = 24;
  function render(t) {
    // caption
    let ci = -1; CAPS.forEach((c, i) => { if (t >= c[0]) ci = i; }); if (t >= FADE0 + .3) ci = -1; setCap(ci);
    tilt.style.opacity = t > FADE0 ? 1 - clamp(t - FADE0) : 1;

    // light front (dawn)
    let front = t < 3.6 ? 200 : t < 4.4 ? lerp(200, 340, eout((t - 3.6) / .8)) : lerp(340, 1190, eio((t - 4.4) / 3.8));
    const open = t < 3.6 ? 0 : clamp((t - 3.6) / 2.5);
    const bloom = ss(17.0, 18.8, t);
    const roadOp = lerp(.55, 1, open);
    const glowCol = mix(ofc('b9772c'), ofc('8fd08e'), bloom), lineCol = mix(ofc('c79a52'), ofc('e8ffe4'), bloom);
    roads.forEach(r => {
      const rev = r.lenAtX(front);
      r.glow.style.strokeDasharray = r.line.style.strokeDasharray = r.L;
      r.glow.style.strokeDashoffset = r.line.style.strokeDashoffset = r.L - rev;
      r.glow.setAttribute('stroke', glowCol); r.line.setAttribute('stroke', lineCol);
      r.glow.setAttribute('stroke-width', lerp(8, 16, bloom)); r.line.setAttribute('stroke-width', lerp(2, 3.2, bloom));
      const racing = t > 3.6 && t < 8.6;
      const hp = r.line.getPointAtLength(Math.min(rev, r.L));
      r.head.setAttribute('cx', hp.x); r.head.setAttribute('cy', hp.y);
      r.head.setAttribute('opacity', racing ? .95 * (1 - ss(7.6, 8.6, t)) : 0); r.head.setAttribute('r', lerp(5, 9, open));
    });
    gGlow.setAttribute('opacity', roadOp * lerp(.55, .8, open) * lerp(1, 1.3, bloom)); gLine.setAttribute('opacity', roadOp);
    mc.setAttribute('r', Math.max(150, front * .5 + 220)); mc.setAttribute('cx', front * .5 - 60 + 40);
    lake.setAttribute('opacity', ss(560, 900, front) * .95); lakeGlow.setAttribute('opacity', ss(560, 900, front) * (.15 + .5 * bloom));
    dawn.style.opacity = ss(5, 8.5, t) * (1 - .4 * bloom) + 0 * bloom;
    dawn.style.background = bloom > 0 ? 'radial-gradient(ellipse 60% 75% at 90% 50%,rgba(' + [Math.round(lerp(255, 190, bloom)), Math.round(lerp(196, 245, bloom)), Math.round(lerp(120, 190, bloom))] + ',' + lerp(.2, .26, bloom).toFixed(2) + '),rgba(0,0,0,0) 70%)' : '';

    // waypoints + lights
    WP.forEach(w => {
      w.g.setAttribute('opacity', clamp((front - w.x + 20) / 70));
      let st = '';
      if (w === price) {
        if (t >= TGREEN) st = 'go'; else if (t >= TP1) st = 'warn';
        const blink = st === 'warn' ? .55 + .45 * Math.sin((t - TP1) * 9) : 1;
        w.g.setAttribute('opacity', st === 'warn' ? clamp(blink) : clamp((front - w.x + 20) / 70)); w.halo.setAttribute('r', st === 'warn' ? 16 + 6 * Math.sin((t - TP1) * 9) : 12);
      } else {
        for (const s of lights) if (s.ri === w.ri && lightP(s, t) * w.r.L >= w.len && t >= s.ts) st = 'go';
      }
      if (bloom > .3) st = 'go';
      if (st !== w.state) { w.state = st; w.g.setAttribute('class', 'v4-wp' + (st ? ' ' + st : '')); }
    });
    dest.setAttribute('opacity', clamp((front - 1090) / 80));
    const bp = 1 + .06 * Math.sin(t * 3);
    dHalo.setAttribute('r', lerp(22, 30, bloom) * bp); dHalo.setAttribute('fill', mix(ofc('ffd88a'), ofc('c8ffc4'), bloom));
    dBloom.setAttribute('opacity', bloom * .95); dBloom.setAttribute('r', lerp(30, 70, bloom) * bp);
    dCore.setAttribute('r', lerp(7, 11, bloom)); dCore.setAttribute('fill', mix(ofc('fff4d6'), ofc('f4fff2'), bloom));

    lights.forEach(s => {
      const r = roads[s.ri], on = t >= s.ts && t < 17 + 2;
      const p = lightP(s, t), L = r.L, pos = clamp(p) * L;
      const vis = on ? clamp((t - s.ts) / .5) * (p >= 1 ? 1 - clamp((t - (s.lead ? s.te : s.te)) / .5) : 1) : 0;
      const tr = Math.min(90, pos);
      s.trail.style.strokeDasharray = tr + ' ' + (L * 2); s.trail.style.strokeDashoffset = tr - pos;
      const pt = r.line.getPointAtLength(pos);
      s.dot.setAttribute('cx', pt.x); s.dot.setAttribute('cy', pt.y);
      s.trail.setAttribute('opacity', vis * .85); s.dot.setAttribute('opacity', vis);
      if (s.lead) { const paused = t >= TP1 && t < TP2; s.dot.setAttribute('r', paused ? 4.8 + 1.2 * Math.sin((t - TP1) * 9) : 4.8); }
    });

    // car
    const f = t < TS ? 0 : t < 17.4 ? .55 * (t - TS) / (17.4 - TS) : lerp(.55, 1, eio((t - 17.4) / 2.2));
    const cl = f * carRoad.L, cp = carRoad.line.getPointAtLength(cl), cp2 = carRoad.line.getPointAtLength(Math.min(carRoad.L, cl + 3));
    let ang = Math.atan2(cp2.y - cp.y, cp2.x - cp.x) * 180 / Math.PI;
    const swing = ss(TP1 + .3, TP1 + 1.1, t) * (1 - ss(TGREEN, TGREEN + .8, t));
    const toWp = Math.atan2(price.y - cp.y, price.x - cp.x) * 180 / Math.PI;
    ang = lerp(ang, toWp, swing);
    car.setAttribute('transform', 'translate(' + cp.x.toFixed(1) + ' ' + cp.y.toFixed(1) + ')');
    const cs = t < .9 ? ss(0, .9, t) * .85 : t < 3.6 ? .85 + .06 * Math.sin(t * 5) : t < 4.8 ? lerp(.85, 2.7, eout((t - 3.6) / 1.2)) : lerp(2.7, .55, ss(4.8, 8.4, t));
    const ca = (t < 3.6 ? 1 : t < 4.8 ? 1 : lerp(1, .5, ss(4.8, 8.4, t))) * (1 - bloom * .8) * (t < .9 ? ss(0, .9, t) : 1);
    coneG.setAttribute('transform', 'rotate(' + ang.toFixed(1) + ') scale(' + (cs * (1 + swing * .3)).toFixed(3) + ')');
    coneG.setAttribute('opacity', Math.min(1, ca + swing * .4));
    carDot.setAttribute('opacity', t < .5 ? ss(0, .5, t) : 1);
    const bs = ss(TP1 + .5, TP1 + 1.3, t) * (1 - ss(TGREEN, TGREEN + .35, t));
    const tipK = eout((t - TP1 - .5) / .8);
    beam.setAttribute('x1', cp.x); beam.setAttribute('y1', cp.y); beam.setAttribute('x2', lerp(cp.x, price.x, tipK)); beam.setAttribute('y2', lerp(cp.y, price.y, tipK));
    beam2.setAttribute('x1', cp.x); beam2.setAttribute('y1', cp.y); beam2.setAttribute('x2', lerp(cp.x, price.x, tipK)); beam2.setAttribute('y2', lerp(cp.y, price.y, tipK));
    beam.setAttribute('opacity', bs); beam2.setAttribute('opacity', bs);
  }

  // clock: runs only on screen
  let raf = 0, t = 0, last = 0, running = false;
  const tick = now => {
    if (!running) return;
    const dt = Math.min(.1, (now - last) / 1000); last = now; t += dt;
    if (t >= END) { t = 0; capI = -2; }
    render(t); raf = requestAnimationFrame(tick);
  };
  const start = () => { if (running || reduced || window.__v4hold) return; running = true; last = performance.now(); raf = requestAnimationFrame(tick); };
  const stop = () => { running = false; cancelAnimationFrame(raf); };
  if (reduced) { render(21); }
  else {
    render(0);
    new IntersectionObserver(es => es.forEach(e => (e.isIntersecting ? start() : stop())), { threshold: .15 }).observe(host);
    window.__v4seek = x => { window.__v4hold = 1; stop(); t = x; render(x); };
    window.__v4pause = () => stop();
  }
})();
