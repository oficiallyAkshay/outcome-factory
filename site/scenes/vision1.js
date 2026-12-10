// Vision 1: ten ahead, one for you. One IIFE, plain DOM + SVG, loop runs only while on screen.
(function () {
  const host = document.querySelector('.vision1'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms));
  const NS = 'http://www.w3.org/2000/svg';
  const el = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); e.className = c; if (txt != null) e.textContent = txt; if (p) p.appendChild(e); return e; };

  const CW = 100, X0 = 16, PITCH = (1280 - 32 - CW) / 10, ROW = [150, 300, 450];
  const colX = c => X0 + c * PITCH;
  // id, column, row, title, dependencies ('g' = the goal)
  const DEF = [
    ['A', 1, 0, 'Draw levels', ['g']], ['B', 1, 2, 'Make music', ['g']],
    ['P', 2, 1, 'Pick the look', ['g']], ['C', 2, 0, 'Build level 1', ['A']], ['D', 2, 2, 'Add sound', ['B']],
    ['E', 3, 0, 'Build level 2', ['C']], ['F', 3, 2, 'Mix sound', ['D']], ['G', 3, 1, 'Make icon', ['P']],
    ['H', 4, 0, 'Playtest', ['E', 'F']], ['I', 4, 1, 'Store page', ['G']],
    ['J', 5, 0, 'Fix bugs', ['H']], ['K', 5, 1, 'Trailer', ['I']],
    ['N', 6, 0, 'Final build', ['J']], ['M', 6, 2, 'Set the price', ['K']],
    ['O', 7, 0, 'Test on phone', ['N']], ['Q', 8, 1, 'Send to Apple', ['O', 'M']],
    ['R', 9, 1, 'Apple review', ['Q']], ['S', 10, 1, 'Launch day', ['R']]
  ];
  const PERSON = { P: true, M: true };
  const CAPS = ['You have one goal.', 'It plans ten steps ahead.', 'It runs every step that can run.', 'You are in one place. Everything else moves.', 'Ten steps planned. Two needed you.'];

  let stage, world, svg, ring, ctr, cap, hds, goal, cards, wires;

  function build() {
    host.innerHTML = '';
    stage = el('v1-stage', host); stage.classList.toggle('v1-still', reduced);
    world = el('v1-world', stage);
    const s = Math.min(1, stage.clientWidth / 1280); world.style.transform = `scale(${s})`;
    svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'v1-wires'); world.appendChild(svg);
    hds = []; for (let c = 1; c <= 10; c++) { const h = el('v1-hd', world, String(c)); h.style.left = colX(c) + 'px'; hds[c] = h; }
    goal = el('v1-c goal', world); goal.style.left = X0 + 'px'; goal.style.top = (ROW[1] - 32) + 'px';
    el('v1-t', goal, 'The Climb is live');
    goal.cx = X0; goal.cy = ROW[1]; goal.done = true;
    goal.outs = []; goal.wireEls = []; cards = { g: goal }; wires = [];
    for (const [id, col, row, title, deps] of DEF) {
      const c = el('v1-c', world); c.style.left = colX(col) + 'px'; c.style.top = (ROW[row] - 26) + 'px';
      el('v1-t', c, title); const q = el('v1-q', c); c.sq = [0, 1, 2].map(() => el('', q, null, 'i')); el('v1-ck', c);
      Object.assign(c, { id, col, cx: colX(col), cy: ROW[row], deps: deps.map(d => cards[d]), state: 'wait', done: false, outs: [], wireEls: [] });
      cards[id] = c;
      for (const d of c.deps) {
        const x1 = d.cx + CW, y1 = d.cy, x2 = c.cx, y2 = c.cy, cc = Math.max(12, Math.abs(x2 - x1) / 2);
        const p = document.createElementNS(NS, 'path'); p.setAttribute('d', `M${x1} ${y1} C${x1 + cc} ${y1} ${x2 - cc} ${y2} ${x2} ${y2}`); p.setAttribute('pathLength', '1');
        svg.appendChild(p); wires.push(p); d.outs.push(p); c.wireEls.push(p);
      }
    }
    ring = el('v1-ring', world); el('', ring, 'You', 'b');
    ctr = el('v1-ctr', stage); cap = el('v1-cap', host);
  }
  const all = () => DEF.map(d => cards[d[0]]);
  function count() {
    const a = all(), you = a.filter(c => c.state === 'amber').length, run = a.filter(c => c.state === 'run').length, dn = a.filter(c => c.done).length;
    ctr.textContent = `You: ${you} · Running: ${run} · Done: ${dn} of 18`;
  }
  function ringTo(c) { ring.style.left = (c.cx - 6) + 'px'; ring.style.top = (c.cy - 32) + 'px'; }
  async function say(i, t) { cap.style.opacity = 0; await wait(reduced ? 0 : 300, t); cap.textContent = CAPS[i]; cap.style.opacity = 1; }
  function finish(c) {
    c.state = 'done'; c.done = true; c.className = 'v1-c in done'; c.outs.forEach(p => p.classList.add('fed')); count();
  }
  async function runCard(c, t, extra) {
    if (c.state !== 'wait') return; c.state = 'run'; c.className = 'v1-c in run'; count();
    for (let i = 0; i < 3; i++) { await wait(300, t); c.sq[i].classList.add('f'); }
    await wait(350, t); finish(c); next(t);
  }
  async function person(c, t, lead) {
    c.state = 'amber'; c.className = 'v1-c in amber'; count();
    await wait(lead, t); ring.classList.remove('pulse'); void ring.offsetWidth; ring.classList.add('pulse');
    await wait(900, t);
    for (let i = 0; i < 3; i++) { c.sq[i].classList.add('f'); await wait(350, t); }
    await wait(250, t); finish(c); next(t);
  }
  let t0 = 0;
  function next(t) {
    for (const c of all()) {
      if (c.state !== 'wait' || !c.deps.every(d => d.done)) continue;
      if (c.id === 'P') { c.state = 'amber'; person(c, t, Math.max(200, 2200 - (Date.now() - t0))).catch(() => {}); }
      else if (c.id === 'M') { c.state = 'amber'; c.className = 'v1-c in amber'; count(); ringTo(c); person(c, t, 1300).catch(() => {}); }
      else runCard(c, t).catch(() => {});
    }
  }

  async function loop(t) {
    for (;;) {
      build(); stage.style.opacity = 1; ring.classList.remove('on'); cap.textContent = '';
      await wait(500, t);
      // Beat 1: the goal, alone.
      await say(0, t); await wait(2000, t);
      // Beat 2: the plan unfolds, one column at a time.
      say(1, t).catch(() => {});
      for (let c = 1; c <= 10; c++) {
        hds[c].classList.add('on');
        all().filter(x => x.col === c).forEach(x => { x.className = 'v1-c in'; });
        revealWires(c);
        await wait(520, t);
      }
      await wait(1000, t);
      // Beats 3 to 5: work starts everywhere, you are in one place.
      say(2, t).catch(() => {});
      ctr.classList.add('on'); count();
      goal.outs.forEach(p => p.classList.add('fed'));
      ringTo(cards.P); ring.classList.add('on'); t0 = Date.now();
      setTimeout(() => { if (t === token) say(3, t).catch(() => {}); }, 2200);
      next(t);
      while (!cards.S.done) await wait(100, t);
      await wait(900, t);
      ctr.textContent = 'You answered 2 · It did 16';
      await say(4, t);
      await wait(3000, t);
      stage.style.opacity = 0; cap.style.opacity = 0;
      await wait(900, t);
    }
  }
  function revealWires(col) { // wires drawn as their destination column appears
    DEF.forEach(([id, c]) => { if (c === col) cards[id].wireEls.forEach(p => p.classList.add('on')); });
  }
  function still() {
    build(); hds.forEach(h => h && h.classList.add('on'));
    all().forEach(c => { c.className = 'v1-c in done'; c.done = true; });
    wires.forEach(p => p.classList.add('on', 'fed')); ringTo(cards.M); ring.classList.add('on'); ctr.classList.add('on');
    ctr.textContent = 'You answered 2 · It did 16'; cap.textContent = CAPS[4];
  }
  if (reduced) return still();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
