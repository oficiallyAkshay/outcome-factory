// Scene 2: the dominoes. A plan drawn in pencil, lined up once, tipped once, and the only stop is the one missing piece.
(function () {
  const host = document.querySelector('.vision2'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NS = 'http://www.w3.org/2000/svg';
  const S = 31, DT = 1 / 14, FALL = .3;
  const DEF = {
    T0: ['M40 280 C110 250 170 310 260 280', []],
    U: ['M260 280 C340 280 360 120 480 120', ['T0']],
    M: ['M260 280 C380 250 560 310 700 280 S880 265 960 280', ['T0']],
    L: ['M260 280 C340 280 360 440 480 440', ['T0']],
    Ua: ['M480 120 C560 120 600 80 700 80', ['U']],
    Ub: ['M480 120 C560 120 620 170 700 170', ['U']],
    La: ['M480 440 C560 440 600 390 700 390', ['L']],
    Lb: ['M480 440 C560 440 620 490 700 490', ['L']],
    Ma: ['M700 80 C830 80 850 280 960 280', ['Ua']],
    Mb: ['M700 170 C820 170 860 280 960 280', ['Ub']],
    Mc: ['M700 390 C820 390 860 280 960 280', ['La']],
    Md: ['M700 490 C830 490 850 280 960 280', ['Lb']],
    F: ['M960 280 C1060 260 1140 300 1236 280', ['Ma', 'Mb', 'M', 'Mc', 'Md']]
  };
  const MERGE = ['Ma', 'Mb', 'M', 'Mc', 'Md'];
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms));
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; };
  const flush = e => e.getBoundingClientRect();
  let stage, svg, cap, P, base, fallers, cursor, cpos, flag, cloth, glow, raf, gapOutlines, glowDot, L, stalled;
  const T = () => (performance.now() - base) / 1000;
  const lerp = (a, b, k) => a + (b - a) * k;
  const CR = [233, 228, 218], GR = [143, 208, 142];
  const mix = k => 'rgb(' + CR.map((c, i) => Math.round(lerp(c, GR[i], k))).join(',') + ')';

  function build() {
    host.innerHTML = '';
    stage = document.createElement('div'); stage.className = 'v2-stage' + (reduced ? ' v2-still' : ''); host.appendChild(stage);
    stage.setAttribute('role', 'img'); stage.setAttribute('aria-label', 'An animation: a plan is drawn, dominoes are lined up along it, one is tipped, and the run falls down every branch at once, stopping only at one missing piece.');
    cap = document.createElement('div'); cap.className = 'v2-cap'; host.appendChild(cap);
    svg = el('svg', { viewBox: '0 0 1280 560', preserveAspectRatio: 'xMidYMid meet' }, stage);
    const defs = el('defs', {}, svg);
    const f = el('filter', { id: 'v2wob', x: '-5%', y: '-5%', width: '110%', height: '110%' }, defs);
    el('feTurbulence', { type: 'fractalNoise', baseFrequency: '.018', numOctaves: '2', seed: '4', result: 'n' }, f);
    el('feDisplacementMap', { in: 'SourceGraphic', in2: 'n', scale: '7' }, f);
    const b = el('filter', { id: 'v2blur', x: '-10%', y: '-30%', width: '120%', height: '160%' }, defs);
    el('feGaussianBlur', { stdDeviation: '9' }, b);
    glow = el('g', { filter: 'url(#v2blur)', opacity: 0, style: 'transition:opacity 1.4s ease' }, svg);
    const pencil = el('g', { filter: 'url(#v2wob)' }, svg);
    const hg = el('g', {}, svg), dg = el('g', {}, svg);
    P = {}; fallers = [];
    for (const k in DEF) {
      const p = P[k] = { k, d: DEF[k][0], parents: DEF[k][1], children: [], doms: [] };
      p.node = el('path', { d: p.d, fill: 'none', stroke: ofc('3a3832'), 'stroke-width': 1.6, 'stroke-linecap': 'round' }, pencil);
      el('path', { d: p.d, fill: 'none', stroke: ofc('8fd08e'), 'stroke-width': 16, 'stroke-linecap': 'round' }, glow);
      p.len = p.node.getTotalLength();
    }
    for (const k in P) P[k].parents.forEach(q => P[q].children.push(P[k]));
    // dominoes
    for (const k in P) {
      const p = P[k], off = k === 'T0' ? S * .5 : S * .6, trim = MERGE.includes(k) ? S * .8 : S * .5;
      const start = k === 'F' ? S * .8 : off;
      for (let s = start; s <= p.len - trim; s += S) {
        const a = p.node.getPointAtLength(s), b = p.node.getPointAtLength(s + 1.5), c = p.node.getPointAtLength(Math.max(0, s - 1.5));
        p.doms.push({ x: a.x, y: a.y, ang: Math.atan2(b.y - c.y, b.x - c.x) * 180 / Math.PI, p });
      }
    }
    const m = P.M; const g0 = Math.floor(m.doms.length * .5) - 1;
    for (let i = 0; i < 3; i++) m.doms[g0 + i].missing = true;
    const all = [];
    for (const k in P) P[k].doms.forEach(d => {
      d.g = el('g', { transform: `translate(${d.x.toFixed(1)} ${d.y.toFixed(1)}) rotate(${d.ang.toFixed(1)})` }, d.missing ? null : dg);
      if (d.missing) { d.hole = el('rect', { x: -5, y: -17, width: 10, height: 34, rx: 2.5, class: 'v2-hole', transform: d.g.getAttribute('transform') }, hg); return; }
      d.inner = el('g', { class: 'v2-pop' }, d.g); mkBody(d); all.push(d);
    });
    all.sort((a, b) => a.x - b.x);
    all.forEach((d, i) => { d.inner.style.transitionDelay = (i / all.length * 2.3) + 's'; });
    L = { all, minX: all[0].x };
    cursor = el('g', { opacity: 0, style: 'transition:opacity .35s' }, svg);
    el('path', { d: 'M4 2 L4 19 L8.6 14.9 L11.6 21.6 L14.4 20.4 L11.4 13.8 L17.6 13.4 Z', fill: '#fff', stroke: '#000', 'stroke-width': 1.3, 'stroke-linejoin': 'round', transform: 'scale(1.5)' }, cursor);
    cpos = { x: 120, y: 470, s: 1 }; setCursor();
    flag = el('g', { transform: 'translate(1246 280)', opacity: 0, style: 'transition:opacity .6s' }, svg);
    el('line', { x1: 0, y1: 0, x2: 0, y2: -46, stroke: ofc('8a8f98'), 'stroke-width': 2.5, 'stroke-linecap': 'round' }, flag);
    cloth = el('polygon', { points: '1,-46 27,-37 1,-28', fill: ofc('6a665c'), class: 'v2-flagcloth' }, flag);
    glowDot = el('ellipse', { rx: 26, ry: 26, class: 'v2-glowdot' }, svg);
    stalled = null;
  }
  function mkBody(d) { d.r = el('rect', { x: -5, y: -17, width: 10, height: 34, rx: 2.5, fill: mix(0) }, d.inner); d.fall = Infinity; d.done = false; }
  function setCursor() { cursor.setAttribute('transform', `translate(${cpos.x} ${cpos.y}) scale(${cpos.s}) translate(-6 -3)`); }
  function glide(x, y, dur, t) {
    const x0 = cpos.x, y0 = cpos.y, t0 = performance.now();
    return new Promise((res, rej) => { (function step() {
      if (t !== token) return rej(new Error('stop'));
      const k = Math.min(1, (performance.now() - t0) / (dur * 1000)), e = k < .5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      cpos.x = lerp(x0, x, e); cpos.y = lerp(y0, y, e); setCursor(); k < 1 ? requestAnimationFrame(step) : res();
    })(); });
  }
  const press = async t => { cpos.s = .82; setCursor(); await wait(180, t); cpos.s = 1; setCursor(); };
  function setCap(t, txt) { cap.style.opacity = 0; return wait(300, t).then(() => { cap.textContent = txt; cap.style.opacity = 1; }); }

  // pencil
  function pencil() {
    const raw = {}; let total = 0;
    const order = ['T0', 'U', 'M', 'L', 'Ua', 'Ub', 'La', 'Lb', 'Ma', 'Mb', 'Mc', 'Md', 'F'];
    const startOf = k => P[k].parents.length ? Math.max(...P[k].parents.map(q => startOf(q) + P[q].len / 480)) : 0;
    order.forEach(k => { raw[k] = startOf(k) + P[k].len / 480; total = Math.max(total, raw[k]); });
    const sc = 3.1 / total;
    order.forEach(k => {
      const p = P[k], n = p.node; n.style.strokeDasharray = p.len; n.style.strokeDashoffset = p.len; flush(n);
      n.style.transition = `stroke-dashoffset ${(p.len / 480 * sc).toFixed(2)}s linear ${(startOf(k) * sc).toFixed(2)}s`; n.style.strokeDashoffset = 0;
    });
    flag.setAttribute('opacity', 1); flag.style.transitionDelay = (2.9) + 's';
  }
  // the fall
  function schedule(p, t0, from) {
    from = from || 0;
    for (let i = from; i < p.doms.length; i++) {
      const d = p.doms[i];
      if (d.missing) { p.stall = { t: t0 + (i - from) * DT, idx: i }; return; }
      d.fall = t0 + (i - from) * DT; fallers.push(d);
    }
    p.end = t0 + (p.doms.length - from) * DT;
    p.children.forEach(c => { c.pend = (c.pend == null ? c.parents.length : c.pend) - 1; c.pt = Math.max(c.pt || 0, p.end); if (c.pend === 0) schedule(c, c.pt); });
  }
  function frame() {
    const now = T();
    for (const d of fallers) {
      if (d.done || now < d.fall) continue;
      const p = Math.min(1, (now - d.fall) / FALL), e = p * p * (3 - 2 * p);
      d.r.setAttribute('width', 10 + 19 * e); d.r.setAttribute('fill', d.amber && p >= 1 ? 'var(--of-amber)' : mix(e));
      if (p >= 1) d.done = true;
    }
    raf = requestAnimationFrame(frame);
  }
  function finalState() {
    L.all.forEach(d => { d.inner.classList.add('in'); d.r.setAttribute("width", 29); d.r.setAttribute('fill', mix(1)); });
    P.M.doms.forEach(d => { if (d.missing) { const n = { x: d.x, y: d.y, ang: d.ang, p: P.M }; d.g.setAttribute('transform', d.hole.getAttribute('transform')); dg_add(d); } });
    cloth.setAttribute('fill', ofc('8fd08e')); glow.setAttribute('opacity', .22); flag.setAttribute('opacity', 1);
    for (const k in P) P[k].node.style.strokeDashoffset = 0;
  }
  function dg_add(d) { d.inner = el('g', { class: 'v2-pop in' }, d.g); svg.insertBefore(d.g, cursor); mkBody(d); d.r.setAttribute("width", 29); d.r.setAttribute('fill', mix(1)); d.hole && d.hole.remove(); }

  async function loop(t) {
    for (;;) {
      build(); base = performance.now(); stage.style.opacity = 0; cap.style.opacity = 0; flush(stage); stage.style.opacity = 1;
      cancelAnimationFrame(raf); frame();
      // 1: the pencil plan
      setCap(t, 'See the whole run before you start.').catch(() => {});
      pencil(); await wait(3900, t);
      // 2: line up
      setCap(t, 'Line it up once, ten steps ahead.').catch(() => {});
      L.all.forEach(d => d.inner.classList.add('in'));
      P.M.doms.forEach(d => d.hole && d.hole.classList.add('in'));
      await wait(3600, t);
      // 3: tip one
      setCap(t, 'Tip one. Every branch runs at once.').catch(() => {});
      cursor.setAttribute('opacity', 1);
      const d0 = P.T0.doms[0];
      await glide(d0.x - 26, d0.y + 10, 1.0, t); await press(t);
      schedule(P.T0, T() + .05);
      cursor.setAttribute('opacity', 0);
      // 4: the gap
      const st = P.M.stall, last = P.M.doms[st.idx - 1], gaps = P.M.doms.filter(d => d.missing);
      await wait((st.t - T() + FALL) * 1000, t);
      last.amber = true; last.r.setAttribute('fill', 'var(--of-amber)');
      glowDot.setAttribute('cx', last.x); glowDot.setAttribute('cy', last.y); glowDot.classList.add('on');
      gaps.forEach(d => d.hole.classList.add('pulse'));
      setCap(t, 'One piece was missing. That is the only part it needed you for.').catch(() => {});
      await wait(1500, t);
      const gx = gaps[1].x, gy = gaps[1].y; cpos.x = Math.min(1180, gx + 220); cpos.y = 520; setCursor(); flush(cursor);
      cursor.setAttribute('opacity', 1);
      await glide(gx - 6, gy + 6, 1.0, t);
      for (const d of gaps) {
        await press(t); d.hole.remove(); svg.insertBefore(d.g, cursor);
        d.inner = el('g', { class: 'v2-drop' }, d.g); mkBody(d); d.missing = false; flush(d.g); d.inner.classList.add('in');
        const nx = gaps.indexOf(d) < 2 ? gaps[gaps.indexOf(d) + 1] : null; if (nx) await glide(nx.x - 6, nx.y + 6, .35, t);
      }
      await wait(300, t); cursor.setAttribute('opacity', 0);
      last.amber = false; glowDot.classList.remove('on'); glowDot.setAttribute('opacity', 0); glowDot.style.opacity = 0;
      if (last.done) last.r.setAttribute('fill', mix(1));
      schedule(P.M, T() + .05, st.idx);
      // 5: merge and flag
      const F = P.F; while (F.doms[0].fall === Infinity) await wait(60, t);
      setCap(t, 'Plan ten steps ahead. Then watch it run.').catch(() => {});
      await wait((F.end - T()) * 1000 + FALL * 1000 + 100, t);
      flag.style.transitionDelay = '0s'; cloth.setAttribute('fill', ofc('8fd08e')); cloth.classList.add('wave');
      glow.setAttribute('opacity', .22);
      await wait(3600, t);
      stage.style.opacity = 0; cap.style.opacity = 0; await wait(900, t);
    }
  }
  function still() {
    build(); finalState(); cap.textContent = 'Plan ten steps ahead. Then watch it run.';
  }
  if (reduced) return still();
  build();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++; cancelAnimationFrame(raf);
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
