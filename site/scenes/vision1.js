// Vision 1: The thought. One sentence branches ten steps ahead, then comes true. Plain SVG text on curved branches.
(function () {
  const host = document.querySelector('.vision1'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms));
  const NS = 'http://www.w3.org/2000/svg';
  const sv = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); if (p) p.appendChild(e); return e; };
  const SIZE = [34, 24, 19, 16, 15], COL = [ofc('f2efe9'), ofc('e2ded4'), ofc('c9c4b9'), ofc('aaa599'), ofc('928d82')];
  const CAPS = ['This is how the best operators think: ten steps ahead.', 'Outcome Factory thinks that far, then does it.', 'It brings you the one part that is yours.', 'Plan ten steps ahead. Watch it happen.'];
  // id, parent, angle in degrees, text. Angles are hand-set so the branches fan out with air between them.
  const DEF = [
    ['R', null, 0, 'Ship the game.'],
    ['A', 'R', -40, '…which needs levels'], ['P', 'R', 3, '…and a price'], ['B', 'R', 40, '…and a store page'],
    ['A1', 'A', -42, '…which need art'], ['A2', 'A', -8, '…and sound'], ['P1', 'P', -5, '…which needs a look at what others charge'],
    ['B1', 'B', 14, '…which needs screenshots'], ['B2', 'B', 52, '…and a trailer'],
    ['A1a', 'A1', -30, '…and a palette'], ['A1b', 'A1', -6, '…and animation'], ['A2a', 'A2', 6, '…and music'],
    ['B1a', 'B1', -4, '…and a caption'], ['B1b', 'B1', 30, '…and a device frame'], ['B2a', 'B2', 34, '…and a voice-over'],
    ['P1a', 'P1', -28, '…and a test sale'], ['A1a1', 'A1a', -14, '…in two colours'], ['P1a1', 'P1a', -12, '…and a launch date']
  ];
  const ANSWER = ': $2.99';
  let stage, svg, cap, g, C, map, fit;

  function build() {
    host.innerHTML = '';
    stage = document.createElement('div'); stage.className = 'v1-stage' + (reduced ? ' v1-still' : ''); host.appendChild(stage);
    svg = sv('svg', { class: 'v1-svg', viewBox: '0 0 1240 520', preserveAspectRatio: 'xMidYMid meet' }, stage);
    g = sv('g', {}, svg);
    cap = document.createElement('div'); cap.className = 'v1-cap'; host.appendChild(cap);
    // layout: measure each text, then grow the tree outward from the root
    const meas = sv('text', { class: 'v1-tx', visibility: 'hidden' }, svg);
    const width = (txt, size, wt) => { meas.setAttribute('font-size', size); meas.style.fontWeight = wt || 500; meas.textContent = txt; return meas.getComputedTextLength(); };
    C = []; map = {};
    for (const [id, par, ang, txt] of DEF) {
      const c = { id, par: par && map[par], ang: ang * Math.PI / 180, txt, kids: [] };
      c.depth = par ? c.par.depth + 1 : 0; c.size = SIZE[c.depth]; c.col = COL[c.depth];
      c.tw = width(txt, c.size); c.prefix = [0]; for (let i = 1; i <= txt.length; i++) c.prefix.push(width(txt.slice(0, i), c.size));
      c.aw = id === 'P' ? width(ANSWER, c.size) : 0; c.reserve = id === 'P' ? c.aw + 26 : 0;
      c.off = c.depth ? 10 : 0; c.len0 = c.tw + c.reserve + 10 + c.off;
      if (c.par) c.par.kids.push(c);
      map[id] = c; C.push(c);
    }
    meas.remove();
    for (const c of C) {
      const s = c.par ? c.par.E : { x: 0, y: 0 };
      c.S = s; const L = c.len0, dx = Math.cos(c.ang), dy = Math.sin(c.ang);
      c.E = { x: s.x + dx * L, y: s.y + dy * L };
      const b = 0.07 * L; c.Q = { x: s.x + dx * L / 2 + dy * b, y: s.y + dy * L / 2 - dx * b };
    }
    // fit the world: bounding box of every branch, with room for type above the line
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const c of C) for (const p of [c.S, c.E, c.Q]) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y - c.size - 10); y1 = Math.max(y1, p.y + 8); }
    const k = Math.min((1240 - 60) / (x1 - x0), (520 - 30) / (y1 - y0), 1.2);
    fit = { k, tx: 30 - x0 * k + ((1240 - 60) - (x1 - x0) * k) / 2, ty: 15 - y0 * k + ((520 - 30) - (y1 - y0) * k) / 2 };
    g.setAttribute('transform', `translate(${fit.tx} ${fit.ty}) scale(${k})`);
    for (const c of C) {
      const grp = sv('g', { class: 'v1-cl' + (c.id === 'R' ? ' v1-root' : '') }, g);
      const d = `M${c.S.x} ${c.S.y} Q${c.Q.x} ${c.Q.y} ${c.E.x} ${c.E.y}`;
      c.ln = sv('path', { id: 'v1p' + c.id, class: 'v1-ln', d }, grp); c.plen = c.ln.getTotalLength();
      c.ln.style.strokeDasharray = c.plen; c.ln.style.strokeDashoffset = c.plen;
      const dyo = -(5 + c.size * 0.1);
      c.tx = sv('text', { class: 'v1-tx', 'font-size': c.size, fill: c.col }, grp);
      const tp = sv('textPath', { href: '#v1p' + c.id, startOffset: c.off }, c.tx); c.ts = sv('tspan', { dy: dyo }, tp); c.ans = sv('tspan', { fill: 'var(--of-amber)' }, tp);
      c.stroke = sv('path', { class: 'v1-st', d, transform: `translate(0 ${-(5 + c.size * 0.1 + c.size * 0.3)})` }, grp);
      c.stroke.style.strokeDasharray = `${c.tw} ${c.plen + 20}`; c.stroke.style.strokeDashoffset = c.tw + 4; c.stroke.style.opacity = 1;
      c.grp = grp; c.dyo = dyo;
      if (c.id === 'P') {
        c.yo = sv('text', { class: 'v1-yours', opacity: 0 }, grp); const tp2 = sv('textPath', { href: '#v1p' + c.id, startOffset: c.off + c.tw + 14 }, c.yo);
        sv('tspan', { dy: dyo }, tp2).textContent = 'yours';
      }
      c.cr = sv('rect', { class: 'v1-cr', width: 2.2 / 1, height: c.size * 0.95, rx: 1, opacity: 0 }, g);
    }
    cap.style.opacity = 0;
  }
  function caret(c, n, amber) {
    const l = Math.min(c.plen, (c.off + c.prefix[Math.min(n, c.txt.length)] + (amber ? c.tw - c.prefix[c.txt.length] : 0)) + 2);
    const p = c.ln.getPointAtLength(l), q = c.ln.getPointAtLength(Math.min(c.plen, l + 1)), a = Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
    c.cr.setAttribute('transform', `translate(${p.x} ${p.y}) rotate(${a}) translate(0 ${-(c.size * 0.95 + 4)})`);
    c.cr.setAttribute('opacity', 1);
  }
  async function type(c, t, ms) {
    const n = c.txt.length;
    c.ln.style.strokeDashoffset = c.plen; caret(c, 0);
    for (let i = 1; i <= n; i++) {
      await wait(ms || 40 + (c.depth ? 0 : 20), t);
      c.ts.textContent = c.txt.slice(0, i); caret(c, i);
      c.ln.style.strokeDashoffset = Math.max(0, c.plen * (1 - (c.off + c.prefix[i] + c.reserve * i / n + 10) / c.len0));
    }
    c.ln.style.strokeDashoffset = 0;
    if (c.kids.length) c.cr.setAttribute('opacity', 0); else caret(c, n);
  }
  async function grow(c, t) {
    await type(c, t);
    if (c.kids.length) await wait(150, t);
    await Promise.all(c.kids.map((k, i) => wait(i * 280, t).then(() => grow(k, t))));
  }
  function strike(c) {
    c.cr.setAttribute('opacity', 0); c.tx.classList.remove('amber'); c.tx.classList.add('done'); c.ans.setAttribute('fill', ofc('8fd08e'));
    c.stroke.style.strokeDasharray = `${c.tw + c.aw} ${c.plen + 20}`;
    c.stroke.style.strokeDashoffset = c.tw + c.aw + 4; void c.stroke.getBoundingClientRect(); c.stroke.style.strokeDashoffset = 0;
  }
  async function say(i, t) { cap.style.opacity = 0; await wait(reduced ? 0 : 300, t); cap.textContent = CAPS[i]; cap.style.opacity = 1; }

  async function loop(t) {
    for (;;) {
      build(); stage.style.opacity = 1;
      const R = map.R;
      await wait(400, t);
      // Beat 1: a caret blinks, then the thought types itself.
      R.ln.style.strokeDashoffset = R.plen; caret(R, 0); await wait(1300, t);
      await type(R, t); await wait(1100, t);
      // Beat 2: it branches.
      say(0, t).catch(() => {});
      R.cr.setAttribute('opacity', 0);
      await Promise.all(R.kids.map((k, i) => wait(i * 350, t).then(() => grow(k, t))));
      await wait(1500, t);
      // Beat 3: it comes true, tips first, many at once.
      say(1, t).catch(() => {});
      const byDepth = d => C.filter(c => c.depth === d && c.id !== 'P');
      const wave = async (list, gap) => { for (const c of list) { strike(c); await wait(gap, t); } };
      const P = map.P;
      const w4 = wave(byDepth(4), 220);
      await wait(900, t);
      const w3 = wave(byDepth(3), 140);
      P.tx.classList.add('amber'); P.yo.setAttribute('opacity', 1); // beat 4: the part that is yours
      say(2, t).catch(() => {});
      await wait(1500, t);
      const w2 = wave(byDepth(2), 200);
      await wait(1500, t);
      const w1 = wave(byDepth(1), 250);
      await Promise.all([w4, w3, w2, w1]); await wait(900, t);
      // the answer: a caret returns to the clause and types in amber
      P.yo.setAttribute('opacity', 0); await wait(400, t);
      P.cr.classList.add('amber');
      for (let i = 1; i <= ANSWER.length; i++) {
        P.ans.textContent = ANSWER.slice(0, i);
        const l = P.off + P.tw + width2(P, i); caretAt(P, l); await wait(260, t);
      }
      await wait(700, t); P.cr.classList.remove('amber'); strike(P);
      await wait(1100, t);
      // Beat 5: the root is struck, the strike fades, it becomes Shipped.
      say(3, t).catch(() => {});
      strike(R); await wait(1300, t);
      R.stroke.style.opacity = 0; await wait(500, t);
      shipped(R); stage.querySelector('.v1-svg').classList.add('v1-fin'); svg.classList.add('v1-fin');
      await wait(3600, t);
      stage.style.opacity = 0; cap.style.opacity = 0;
      await wait(900, t);
    }
  }
  function width2(c, i) { return c.aw * i / ANSWER.length; }
  function caretAt(c, l) {
    const p = c.ln.getPointAtLength(l + 2), q = c.ln.getPointAtLength(Math.min(c.plen, l + 3)), a = Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
    c.cr.setAttribute('transform', `translate(${p.x} ${p.y}) rotate(${a}) translate(0 ${-(c.size * 0.95 + 4)})`); c.cr.setAttribute('opacity', 1);
  }
  function shipped(R) {
    C.forEach(c => c.cr.setAttribute('opacity', 0));
    R.tx.style.transition = 'opacity .8s'; R.tx.style.opacity = 0;
    const s = sv('text', { class: 'v1-tx v1-shipped', 'font-size': 52 }, R.grp), tp = sv('textPath', { href: '#v1pR' }, s);
    sv('tspan', { dy: -10 }, tp).textContent = 'Shipped.'; void s.getBoundingClientRect(); s.style.opacity = 1;
  }
  function still() {
    build(); const R = map.R;
    C.forEach(c => { c.ts.textContent = c.txt; c.ln.style.strokeDashoffset = 0; if (c.id !== 'R') c.grp.style.opacity = .25; });
    map.P.ans.textContent = ANSWER; shipped(R); R.tx.style.opacity = 0; cap.textContent = CAPS[3]; cap.style.opacity = 1;
  }
  if (reduced) return still();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(e => { if (e.message !== 'stop') console.error(e); }); }
  }, { threshold: .25 }).observe(host);
})();
