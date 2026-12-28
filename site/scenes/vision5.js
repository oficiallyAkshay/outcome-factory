(function () {
  const root = document.querySelector('.vision5'); if (!root) return;
  const NS = 'http://www.w3.org/2000/svg';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const E = (tag, a, p) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); if (p) p.appendChild(e); return e; };
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const eio = p => p < .5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
  const eo = p => 1 - Math.pow(1 - p, 3);
  const CREAM = ofc('e9e4da'), BLUE = ofc('c9d8ff'), GREEN = ofc('8fd08e'), AMBER = getComputedStyle(document.documentElement).getPropertyValue('--of-amber').trim();

  const stage = document.createElement('div'); stage.className = 'v5stage';
  const cap = document.createElement('div'); cap.className = 'v5cap';
  root.append(stage, cap);
  const svg = E('svg', { viewBox: '0 0 1240 520', preserveAspectRatio: 'xMidYMid meet' }, stage);
  svg.innerHTML = `<defs>
    <radialGradient id="v5st" cx=".36" cy=".3" r=".8"><stop offset="0" stop-color="${ofc('fbf8f1')}"/><stop offset=".55" stop-color="${ofc('e9e4da')}"/><stop offset="1" stop-color="${ofc('b3ad9f')}"/></radialGradient>
    <radialGradient id="v5sg" cx=".36" cy=".3" r=".8"><stop offset="0" stop-color="${ofc('f4fbf0')}"/><stop offset=".55" stop-color="${ofc('cfeccb')}"/><stop offset="1" stop-color="${ofc('7fbf7e')}"/></radialGradient>
    <linearGradient id="v5bd" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${ofc('0c0d10')}"/><stop offset="1" stop-color="${ofc('15171b')}"/></linearGradient>
    <radialGradient id="v5hz" cx=".5" cy=".3" r=".6"><stop offset="0" stop-color="${ofc('c9d8ff')}" stop-opacity=".07"/><stop offset="1" stop-color="${ofc('c9d8ff')}" stop-opacity="0"/></radialGradient>
    <filter id="v5b4" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="4"/></filter>
    <filter id="v5b2" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.2"/></filter>
    <filter id="v5b10" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="10"/></filter>
  </defs>`;
  const world = E('g', {}, svg);
  const L = n => E('g', {}, world);
  const gBoard = L(), gDots = L(), gGlowB = E('g', { filter: 'url(#v5b4)' }, world), gGlowG = E('g', { filter: 'url(#v5b4)' }, world),
    gCoreB = L(), gCoreG = L(), gGhost = L(), gSolid = L(), gTok = L(), gFx = L(), gHand = L(), gTxt = L();

  // perspective, by hand
  const P = (c, r) => { const t = r / 7, s = .78 + .22 * t; return { x: 620 + (c - 11) * 50 * s, y: 98 + t * 365, s }; };
  const R = s => 16 * s;

  // board
  const bc = [[-.8, -.8], [22.8, -.8], [22.8, 7.8], [-.8, 7.8]].map(([c, r]) => P(c, r));
  E('polygon', { points: bc.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' '), fill: 'url(#v5bd)', stroke: ofc('1d1f25'), 'stroke-width': 1.2 }, gBoard);
  E('ellipse', { cx: 620, cy: 250, rx: 600, ry: 200, fill: 'url(#v5hz)' }, gBoard);
  for (let r = 0; r <= 7; r++) for (let c = 0; c <= 22; c++) {
    const p = P(c, r);
    E('circle', { cx: p.x, cy: p.y, r: 1.7 * p.s, fill: ofc('cfd6e6'), opacity: (.1 + .16 * r / 7).toFixed(3) }, gDots);
  }

  // graph
  const rows = { 1: [2, 4, 6], 2: [1, 3, 5], 3: [2, 4, 6], 4: [1, 3, 5, 7], 5: [2, 4, 6], 6: [1, 3, 5], 7: [2, 4, 6], 8: [1, 3, 5, 7], 9: [2, 4, 6], 10: [4] };
  const adj = {
    '0_4': ['1_2', '1_4', '1_6'], '1_2': ['2_1', '2_3'], '1_4': ['2_3', '2_5'], '1_6': ['2_5'],
    '2_1': ['3_2'], '2_3': ['3_2', '3_4'], '2_5': ['3_4', '3_6'],
    '3_2': ['4_1', '4_3'], '3_4': ['4_3', '4_5'], '3_6': ['4_5', '4_7'],
    '4_1': ['5_2'], '4_3': ['5_2', '5_4'], '4_5': ['5_4', '5_6'], '4_7': ['5_6'],
    '5_2': ['6_1', '6_3'], '5_4': ['6_3', '6_5'], '5_6': ['6_5'],
    '6_1': ['7_2'], '6_3': ['7_2', '7_4'], '6_5': ['7_4', '7_6'],
    '7_2': ['8_1', '8_3'], '7_4': ['8_3', '8_5'], '7_6': ['8_5', '8_7'],
    '8_1': ['9_2'], '8_3': ['9_2', '9_4'], '8_5': ['9_4'], '8_7': ['9_6'],
    '9_2': ['10_4'], '9_4': ['10_4'], '9_6': ['10_4']
  };
  const nodes = {}; const mk = (id, d, r) => { nodes[id] = { id, d, r, c: 1 + 2 * d, in: [], out: [], ...P(1 + 2 * d, r) }; };
  mk('0_4', 0, 4); for (const d in rows) rows[d].forEach(r => mk(d + '_' + r, +d, r));
  const edges = [];
  for (const a in adj) adj[a].forEach(b => { const e = { a: nodes[a], b: nodes[b] }; edges.push(e); nodes[a].out.push(e); nodes[b].in.push(e); });
  const Y = nodes['6_5'], FIN = nodes['10_4'], S = nodes['0_4'];

  // timeline
  const TP = 9.0, STEP = .58, TOK = .5, LOOP = 22.0, TLAND = 15.0, GLIDE = 1.4;
  S.arr = TP;
  const order = Object.values(nodes).sort((a, b) => a.d - b.d);
  order.forEach(n => {
    if (n === S) return;
    if (n === FIN) return;
    if (n === Y) { n.ready = Math.min(...n.in.map(e => e.a.arr + STEP)); n.arr = TLAND; return; }
    n.arr = Math.min(...n.in.map(e => e.a.arr + .08 + TOK));
  });
  const maxD9 = Math.max(...FIN.in.map(e => e.a.arr));
  FIN.arr = maxD9 + .08 + TOK + .1;
  edges.forEach(e => {
    e.ds = 3.0 + e.a.d * .4; e.dd = .9;
    e.fire = e.b === Y ? TLAND : e.b === FIN ? maxD9 + .08 : e.a.arr + .08;
    e.tok = e.b !== Y; e.dur = e.b === Y ? .6 : e.b === FIN ? TOK + .1 : TOK;
    const p1 = e.a, p2 = e.b, dx = p2.x - p1.x, lift = 30 * (p1.s + p2.s) / 2;
    e.d = `M${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C${(p1.x + dx * .4).toFixed(1)} ${(p1.y - lift).toFixed(1)} ${(p2.x - dx * .4).toFixed(1)} ${(p2.y - lift).toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    const o = { fill: 'none', 'stroke-linecap': 'round' };
    e.gb = E('path', { ...o, d: e.d, stroke: BLUE, 'stroke-width': 6 }, gGlowB);
    e.cb = E('path', { ...o, d: e.d, stroke: BLUE, 'stroke-width': 1.4 }, gCoreB);
    e.gg = E('path', { ...o, d: e.d, stroke: GREEN, 'stroke-width': 6 }, gGlowG);
    e.cg = E('path', { ...o, d: e.d, stroke: GREEN, 'stroke-width': 1.6 }, gCoreG);
    e.len = e.cb.getTotalLength();
    [e.gb, e.cb, e.gg, e.cg].forEach(p => { p.setAttribute('stroke-dasharray', e.len + ' ' + (e.len + 4)); p.setAttribute('stroke-dashoffset', e.len + 2); p.setAttribute('opacity', 0); });
    if (e.tok) {
      e.tg = E('g', { opacity: 0 }, gTok);
      e.tsh = E('ellipse', { rx: R(p1.s) * .9, ry: R(p1.s) * .38, fill: '#000', opacity: .6 }, e.tg);
      e.tb = E('circle', { r: R(p1.s), fill: 'url(#v5st)' }, e.tg);
    }
  });
  const stoneBody = (parent, r, fill = 'url(#v5st)') => {
    const g = E('g', { opacity: 0 }, parent);
    E('ellipse', { cx: 0, cy: r * .45, rx: r * .95, ry: r * .38, fill: '#000', opacity: .65 }, g);
    E('circle', { cx: 0, cy: 0, r, fill }, g);
    return g;
  };
  order.forEach(n => {
    if (n === S) return;
    const r = R(n.s), fin = n === FIN, rr = fin ? r * 1.7 : r;
    n.ghost = E('g', { opacity: 0, transform: `translate(${n.x} ${n.y})` }, gGhost);
    n.gc = E('circle', { r: r * (fin ? 1.2 : 1), fill: 'rgba(5,5,5,.5)', stroke: CREAM, 'stroke-width': 1.3 }, n.ghost);
    n.gt = E('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 13.5, 'font-weight': 600, fill: CREAM, 'font-family': 'Inter Var,system-ui,sans-serif', y: .5 }, n.ghost); n.gt.textContent = n.d;
    if (n !== Y) { n.solid = stoneBody(gSolid, rr, fin ? 'url(#v5sg)' : 'url(#v5st)'); n.solid.setAttribute('transform', `translate(${n.x} ${n.y})`); }
    n.gop = .92 - .058 * n.d;
  });
  // left-side stones
  const deco = [[0, 2], [1, 6], [0, 5], [2, 7]].map(([c, r]) => { const p = P(c, r); const g = stoneBody(gSolid, R(p.s)); g.setAttribute('transform', `translate(${p.x} ${p.y})`); g.setAttribute('opacity', 1); return g; });

  // your stone
  const hs = S.s, hr = R(hs) * 1.05;
  const hPath = E('path', { d: `M${S.x} ${S.y} C${S.x + (Y.x - S.x) * .25} ${S.y - 190} ${Y.x - (Y.x - S.x) * .25} ${Y.y - 190} ${Y.x} ${Y.y}`, fill: 'none' }, svg); const hLen = hPath.getTotalLength();
  const hHalo = E('circle', { r: hr * 2.1, fill: CREAM, opacity: 0, filter: 'url(#v5b10)' }, gHand);
  const hSh = E('ellipse', { rx: hr, ry: hr * .4, fill: '#000', filter: 'url(#v5b2)' }, gHand);
  const hB = E('circle', { r: hr, fill: 'url(#v5st)' }, gHand);
  const hRing = E('circle', { r: hr + 5, fill: 'none', stroke: AMBER, 'stroke-width': 1.4, opacity: 0 }, gHand);

  // arrow (beat 1)
  const T1 = P(3, 4), a0 = { x: S.x + 20, y: S.y - 8 };
  const aPath = E('path', { d: `M${a0.x} ${a0.y} Q${(a0.x + T1.x) / 2} ${S.y - 44} ${T1.x - 24} ${T1.y - 12}`, fill: 'none', stroke: CREAM, 'stroke-width': 2.2, 'stroke-linecap': 'round', opacity: 0 }, gFx);
  const aLen = aPath.getTotalLength(); aPath.setAttribute('stroke-dasharray', aLen + ' ' + (aLen + 4));
  const aHead = E('path', { d: 'M-9 -6 L0 0 L-9 6', fill: 'none', stroke: CREAM, 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', opacity: 0 }, gFx);
  const aTgt = E('circle', { cx: T1.x, cy: T1.y, r: 9, fill: 'none', stroke: CREAM, 'stroke-width': 1.2, opacity: 0 }, gFx);
  const aEnd = aPath.getPointAtLength(aLen), aPrev = aPath.getPointAtLength(aLen - 3);
  aHead.setAttribute('transform', `translate(${aEnd.x} ${aEnd.y}) rotate(${Math.atan2(aEnd.y - aPrev.y, aEnd.x - aPrev.x) * 180 / Math.PI})`);

  // yours label, ripples, bloom
  const yLab = E('text', { x: Y.x, y: Y.y - R(Y.s) - 14, 'text-anchor': 'middle', 'font-size': 15, 'font-weight': 700, fill: AMBER, 'font-family': 'Inter Var,system-ui,sans-serif', opacity: 0, 'letter-spacing': '.04em' }, gTxt); yLab.textContent = 'yours';
  const yGlow = E('circle', { cx: Y.x, cy: Y.y, r: R(Y.s) * 1.8, fill: AMBER, opacity: 0, filter: 'url(#v5b10)' }, gFx);
  const rip = [0, 1, 2].map(() => E('ellipse', { cx: Y.x, cy: Y.y, rx: 10, ry: 4, fill: 'none', stroke: CREAM, 'stroke-width': 1.5, opacity: 0 }, gFx));
  const fGlow = E('circle', { cx: FIN.x, cy: FIN.y, r: R(FIN.s) * 3, fill: GREEN, opacity: 0, filter: 'url(#v5b10)' }, gFx);
  const fRip = [0, 1].map(() => E('ellipse', { cx: FIN.x, cy: FIN.y, rx: 10, ry: 4, fill: 'none', stroke: GREEN, 'stroke-width': 1.8, opacity: 0 }, gFx));

  const caps = ['Most people see the next move.', 'A master sees ten moves ahead.', 'Outcome Factory plays every line at once.', 'It waits for you on the one move that is yours.', 'Think ten moves ahead. Watch them played.'];
  const capAt = t => t < 3 ? 0 : t < 8.6 ? 1 : t < Y.ready + .1 ? 2 : t < FIN.arr - .6 ? 3 : 4;
  let token = 0, curCap = -1;
  function setCap(i, tk, instant) {
    if (i === curCap) return; const first = curCap < 0; curCap = i;
    if (instant || first) { cap.textContent = caps[i]; cap.style.opacity = 1; return; }
    cap.style.opacity = 0;
    setTimeout(() => { if (tk === token || reduced) { cap.textContent = caps[i]; cap.style.opacity = 1; } }, 330);
  }

  function render(t) {
    world.setAttribute('opacity', (clamp(t / .7) * (1 - clamp((t - 20.7) / 1.1))).toFixed(3));
    // arrow
    const ap = eio(clamp((t - .7) / .8)), aOut = 1 - clamp((t - 3.0) / .7);
    aPath.setAttribute('stroke-dashoffset', (aLen * (1 - ap)).toFixed(1));
    aPath.setAttribute('opacity', (ap > 0 ? aOut : 0).toFixed(3));
    aHead.setAttribute('opacity', (clamp((ap - .9) * 10) * aOut).toFixed(3));
    aTgt.setAttribute('opacity', (clamp((t - 1.3) / .5) * aOut * (.5 + .4 * Math.sin(t * 4))).toFixed(3));
    // edges
    edges.forEach(e => {
      const dp = eio(clamp((t - e.ds) / e.dd));
      const bo = dp > 0 ? 1 : 0, dim = .7 - .035 * e.b.d;
      [e.gb, e.cb].forEach(p => p.setAttribute('stroke-dashoffset', (e.len * (1 - dp) + 2).toFixed(1)));
      e.gb.setAttribute('opacity', (bo * dim * .55).toFixed(3));
      e.cb.setAttribute('opacity', (bo * (dim + .15)).toFixed(3));
      const g = eio(clamp((t - e.fire) / e.dur));
      [e.gg, e.cg].forEach(p => p.setAttribute('stroke-dashoffset', (e.len * (1 - g) + 2).toFixed(1)));
      e.gg.setAttribute('opacity', (g > 0 ? .5 : 0));
      e.cg.setAttribute('opacity', (g > 0 ? .95 : 0));
      if (e.tok) {
        const tp = clamp((t - e.fire) / e.dur);
        if (tp > 0 && tp < 1) {
          const pt = e.cb.getPointAtLength(e.len * eio(tp)), lf = 7 * Math.sin(Math.PI * tp);
          e.tg.setAttribute('opacity', 1);
          e.tsh.setAttribute('cx', pt.x.toFixed(1)); e.tsh.setAttribute('cy', (pt.y + R(e.a.s) * .45).toFixed(1));
          e.tb.setAttribute('cx', pt.x.toFixed(1)); e.tb.setAttribute('cy', (pt.y - lf).toFixed(1));
        } else e.tg.setAttribute('opacity', 0);
      }
    });
    // nodes
    order.forEach(n => {
      if (n === S) return;
      const minDs = Math.min(...n.in.map(e => e.ds)), gin = clamp((t - minDs - .55) / .5);
      const sp = clamp((t - n.arr) / .35), solid = n === Y ? 0 : eo(sp);
      const ghostOp = n.gop * gin * (1 - clamp((t - n.arr) / .3));
      let go = n === Y && t >= TLAND ? 0 : ghostOp;
      n.ghost.setAttribute('opacity', go.toFixed(3));
      n.gt.setAttribute('opacity', 1);
      if (n === Y) {
        const am = clamp((t - Y.ready) / .4) * (1 - clamp((t - TLAND + .15) / .25));
        if (am > 0) {
          const pulse = 1 + .1 * Math.sin((t - Y.ready) * 6);
          n.ghost.setAttribute('opacity', Math.max(go, am).toFixed(3));
          n.gc.setAttribute('stroke', AMBER); n.gc.setAttribute('stroke-width', 2); n.gc.setAttribute('r', (R(n.s) * pulse).toFixed(2)); n.gt.setAttribute('fill', AMBER);
        }
        yLab.setAttribute('opacity', (am * (.85 + .15 * Math.sin((t - Y.ready) * 6))).toFixed(3));
        yGlow.setAttribute('opacity', (am * (.22 + .1 * Math.sin((t - Y.ready) * 6))).toFixed(3));
      } else {
        const outEnd = n.out.length ? Math.max(...n.out.map(e => e.fire + e.dur)) : 1e9;
        const dimv = n === FIN ? 1 : 1 - .5 * eio(clamp((t - outEnd - .3) / .8));
        const sc = .7 + .3 * solid;
        n.solid.setAttribute('opacity', (solid * dimv).toFixed(3));
        n.solid.setAttribute('transform', `translate(${n.x} ${n.y}) scale(${(n === FIN ? sc * (1 + .25 * Math.sin(Math.PI * clamp((t - n.arr) / 1.4))) : sc).toFixed(3)})`);
      }
    });
    // hand
    const gp = clamp((t - (TLAND - GLIDE)) / GLIDE), ge = eio(gp);
    const pt = hPath.getPointAtLength(hLen * ge);
    const lift = (14 + 2 * Math.sin(t * 2) + 22 * Math.sin(Math.PI * gp)) * (1 - eio(clamp((gp - .78) / .22)));
    hB.setAttribute('cx', pt.x.toFixed(1)); hB.setAttribute('cy', (pt.y - lift).toFixed(1));
    hSh.setAttribute('cx', pt.x.toFixed(1)); hSh.setAttribute('cy', (pt.y + hr * .35).toFixed(1));
    hSh.setAttribute('rx', (hr * (1 + lift / 70)).toFixed(1)); hSh.setAttribute('ry', (hr * .4 * (1 + lift / 70)).toFixed(1));
    hSh.setAttribute('opacity', (.9 / (1 + lift / 40)).toFixed(3));
    hHalo.setAttribute('cx', pt.x.toFixed(1)); hHalo.setAttribute('cy', (pt.y - lift).toFixed(1));
    hHalo.setAttribute('opacity', (clamp(t / 1) * .13 * (lift / 20 > 1 ? 1 : lift / 20)).toFixed(3));
    hRing.setAttribute('cx', pt.x.toFixed(1)); hRing.setAttribute('cy', (pt.y - lift).toFixed(1));
    hRing.setAttribute('opacity', (clamp((t - 11.9) / .4) * (1 - clamp((t - TLAND) / .3)) * .0).toFixed(3));
    hB.parentNode.setAttribute('opacity', clamp(t / .5));
    hB.setAttribute('r', hr);
    // ripples
    rip.forEach((r, k) => { const p = clamp((t - TLAND - k * .28) / 1.2); r.setAttribute('rx', (R(Y.s) * (.9 + 3.4 * eo(p))).toFixed(1)); r.setAttribute('ry', (R(Y.s) * (.9 + 3.4 * eo(p)) * .42).toFixed(1)); r.setAttribute('opacity', (p > 0 && p < 1 ? .6 * (1 - p) : 0).toFixed(3)); });
    const fp = clamp((t - FIN.arr) / 1.6);
    fGlow.setAttribute('opacity', (fp > 0 ? .5 * Math.sin(Math.PI * Math.min(1, fp * .7 + .0)) * .9 + .2 * clamp(fp) : 0).toFixed(3));
    fGlow.setAttribute('r', (R(FIN.s) * (1.5 + 2.2 * eo(fp))).toFixed(1));
    fRip.forEach((r, k) => { const p = clamp((t - FIN.arr - k * .35) / 1.4); const rr = R(FIN.s) * 1.7 * (1 + 3.2 * eo(p)); r.setAttribute('rx', rr.toFixed(1)); r.setAttribute('ry', (rr * .42).toFixed(1)); r.setAttribute('opacity', (p > 0 && p < 1 ? .7 * (1 - p) : 0).toFixed(3)); });
  }

  const fz = /[?&]t=([\d.]+)/.exec(location.search);
  if (fz) { window.__v5 = t => { render(t); setCap(capAt(t), 0, true); }; window.__v5(+fz[1]); return; }
  if (reduced) { world.setAttribute('opacity', 1); render(20.3); curCap = -1; cap.textContent = caps[4]; cap.style.opacity = 1; return; }
  function loop(tk) {
    let t0 = performance.now();
    const f = () => {
      if (tk !== token) return;
      let t = (performance.now() - t0) / 1000;
      if (t >= LOOP) { t0 += LOOP * 1000; t -= LOOP; }
      render(t); setCap(capAt(t), tk); requestAnimationFrame(f);
    };
    f();
  }
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++; curCap = -1;
    if (on) loop(token);
  }, { threshold: .25 }).observe(root);
})();
