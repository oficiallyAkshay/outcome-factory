// Scene 2: the horizon stays ten ahead. A world layer is panned and scaled by one camera; the plan is always ten steps to the right of "now".
(function () {
  const host = document.querySelector('.vision2'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const speed = Number(new URLSearchParams(location.search).get('slow')) || 1;
  const NS = 'http://www.w3.org/2000/svg', EASE = 'cubic-bezier(.3,0,.1,1)';
  const P = 116, CW = 88, CH = 62, X0 = 16, GY = 38, AHEAD = 10;
  const LIST = [['Draw the levels'], ['Build level one', 'Add sound'], ['Playtest'], ['Fix what they found', 'Store page'], ['Trailer'], ['Set the price', 'Screenshots'], ['Send to Apple'], ['Launch day'], ['Week one fixes', 'Reply to players'], ['Level pack two'], ['Android version', 'Press kit'], ['A second game'], ['Sketch new levels', 'Pick a theme'], ['Build the levels'], ['Music', 'New sounds'], ['Playtest again'], ['Fix the bugs'], ['Store page two', 'Trailer two'], ['Send update to Apple'], ['Launch day two'], ['Week one fixes again']];
  const SLIDE = [1.6, 1.4, 1.25, 1.1, 1.0];
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms * speed));
  const mk = (tag, cls, p, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; if (p) p.appendChild(e); return e; };
  const flush = e => e.offsetWidth;
  let stage, world, svg, cap, ruler, band, chip, cursor, steps, W, sF, done, tagToday;

  function build() {
    host.innerHTML = '';
    stage = mk('div', 'v2-stage' + (reduced ? ' v2-still' : ''), host); stage.setAttribute('role', 'img');
    stage.setAttribute('aria-label', 'An animation: the work moves forward one step at a time, and the plan always stays ten steps ahead of it.');
    cap = mk('div', 'v2-cap', host);
    W = stage.clientWidth; sF = Math.max(.5, Math.min(1.2, W / 1280));
    band = mk('div', 'v2-band', stage); band.style.left = (X0 * sF - 8) + 'px'; band.style.width = (CW * sF + 16) + 'px';
    world = mk('div', 'v2-world', stage);
    svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'v2-wires'); svg.setAttribute('width', 1); svg.setAttribute('height', 1); world.appendChild(svg);
    ruler = mk('div', 'v2-ruler', stage);
    for (let k = 0; k <= AHEAD; k++) { const tk = mk('div', 'v2-tick' + (k ? '' : ' now'), ruler, k ? '+' + k : 'now'); tk.style.left = ((X0 + CW / 2 + k * P) * sF) + 'px'; tk.style.opacity = (1 - .6 * k / AHEAD).toFixed(2); }
    chip = mk('div', 'v2-chip', stage); chip.innerHTML = 'Done: <b class="d">0</b> · Planned ahead: <b class="p">0</b>';
    cursor = mk('div', 'v2-cursor', stage);
    cursor.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 2 L4 19 L8.6 14.9 L11.6 21.6 L14.4 20.4 L11.4 13.8 L17.6 13.4 Z" fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    steps = new Map(); done = 0;
    cursor.style.left = (W - 140) + 'px'; cursor.style.top = '470px';
  }
  const op = (n, a) => { const d = n - a; return d < 0 || d > AHEAD ? 0 : 1 - .7 * d / AHEAD; };
  const camFinal = a => ({ tx: (X0 - a * P) * sF, ty: 250, s: sF });
  const camTight = () => { const s = 3 * sF; return { tx: W / 2 - CW / 2 * s, ty: 262, s }; };
  function cam(c, dur) {
    world.style.transition = dur ? `transform ${dur * speed}s ${EASE}` : 'none';
    world.style.transform = `translate(${c.tx}px,${c.ty}px) scale(${c.s})`;
  }
  function makeStep(n) {
    const titles = LIST[n % LIST.length], st = { n, cards: [], wiresIn: [], wiresOut: [] };
    titles.forEach((t, i) => {
      const cy = titles.length === 1 ? 0 : (i ? GY : -GY);
      const el = mk('div', 'v2-card', world); el.style.left = n * P + 'px'; el.style.top = (cy - CH / 2) + 'px';
      mk('div', 'v2-t', el, t); const q = mk('div', 'v2-q', el); const sq = [0, 1, 2, 3].map(() => mk('i', '', q));
      mk('div', 'v2-needtag', el, 'Needs you');
      st.cards.push({ el, sq, cy });
    });
    steps.set(n, st);
    const prev = steps.get(n - 1);
    if (prev) {
      const pairs = [];
      if (prev.cards.length === 1 || st.cards.length === 1) prev.cards.forEach(a => st.cards.forEach(b => pairs.push([a, b])));
      else prev.cards.forEach((a, i) => pairs.push([a, st.cards[i]]));
      pairs.forEach(([a, b]) => {
        const x1 = (n - 1) * P + CW, y1 = a.cy, x2 = n * P, y2 = b.cy, c = Math.max(14, Math.abs(x2 - x1) / 2);
        const p = document.createElementNS(NS, 'path'); p.setAttribute('d', `M${x1} ${y1} C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`);
        svg.appendChild(p); const len = p.getTotalLength(); p.style.strokeDasharray = len; p.style.strokeDashoffset = len;
        p.len = len; st.wiresIn.push(p); prev.wiresOut.push(p);
      });
    }
    return st;
  }
  const eachEl = (st, f) => { st.cards.forEach(c => f(c.el)); st.wiresIn.forEach(f); };
  function apply(a, dur, stagger, base) {
    steps.forEach((st, n) => eachEl(st, e => {
      const o = op(n, a);
      e.style.setProperty('--od', dur * speed + 's'); e.style.setProperty('--odl', (o > 0 ? (base + Math.max(0, n - a) * stagger) : 0) * speed + 's'); e.style.opacity = o;
    }));
  }
  function draw(st, dur, delay) { st.wiresIn.forEach(p => { p.style.setProperty('--dd', dur * speed + 's'); p.style.setProperty('--ddl', delay * speed + 's'); p.style.strokeDashoffset = 0; }); }
  function setCap(t, txt) { cap.style.opacity = 0; return wait(300, t).then(() => { cap.textContent = txt; cap.style.opacity = 1; }); }
  const chipSet = (cls, v) => { const b = chip.querySelector('.' + cls); b.textContent = v; if (!reduced) { b.classList.add('bump'); setTimeout(() => b.classList.remove('bump'), 350 * speed); } };
  const fill = async (c, from, to, gap, t) => { for (let j = from; j < to; j++) { await wait(gap, t); c.sq[j].classList.add('on'); } };
  function finish(st) { st.cards.forEach(c => { c.el.classList.remove('run', 'need'); c.el.classList.add('done'); }); st.wiresOut.forEach(w => w.classList.add('carried')); done += st.cards.length; chipSet('d', done); }

  async function amber(st, t) {
    const c = st.cards[1];
    c.el.classList.add('need'); await wait(900, t);
    const sr = stage.getBoundingClientRect(), r = c.el.getBoundingClientRect();
    cursor.style.opacity = 1; flush(cursor);
    cursor.style.left = (r.left - sr.left + r.width * .55) + 'px'; cursor.style.top = (r.top - sr.top + r.height * .5) + 'px';
    await wait(1100, t); cursor.classList.add('press'); await wait(220, t); cursor.classList.remove('press');
    c.el.classList.remove('need'); await wait(200, t); cursor.style.opacity = 0;
  }
  async function work(a, t) {
    const st = steps.get(a); st.cards.forEach(c => c.el.classList.add('run'));
    if (a === 0) { await Promise.all(st.cards.map(c => fill(c, 3, 4, 500, t))); }
    else if (a === 3) {
      await Promise.all([fill(st.cards[0], 0, 4, 220, t), fill(st.cards[1], 0, 2, 220, t)]);
      await amber(st, t); await fill(st.cards[1], 2, 4, 220, t);
    } else await Promise.all(st.cards.map((c, i) => fill(c, 0, 4, 220 + i * 40, t)));
    await wait(300, t); finish(st);
  }
  async function slide(a, t) { // a is the step that is now finished; the world moves to a+1
    const dur = SLIDE[a], newStep = makeStep(a + AHEAD + 1);
    flush(world);
    cam(camFinal(a + 1), dur); apply(a + 1, dur * .85, 0, 0); draw(newStep, .9, dur * .3);
    chipSet('p', AHEAD);
    setTimeout(() => { for (const [n, s] of steps) if (n < a) { eachEl(s, e => e.remove()); steps.delete(n); } }, (dur + 1) * 1000 * speed);
    await wait(dur * 550, t);
    return dur;
  }

  async function loop(t) {
    for (;;) {
      build(); cap.textContent = ''; cap.style.opacity = 0; stage.style.opacity = 0;
      for (let n = 0; n <= AHEAD; n++) makeStep(n);
      const s0 = steps.get(0); s0.cards[0].el.classList.add('run');
      mk('div', 'v2-today', s0.cards[0].el, 'Today');
      cam(camTight(), 0); apply(0, 0, 0, 0); steps.forEach((st, n) => { if (n) eachEl(st, e => { e.style.opacity = 0; }); });
      flush(world); stage.style.opacity = 1;
      // beat 1: one card, tight
      cap.textContent = 'Today’s work.'; cap.style.opacity = 1;
      await wait(700, t);
      await fill(s0.cards[0], 0, 3, 450, t);
      await wait(400, t);
      // beat 2: pull back
      s0.cards[0].el.querySelector('.v2-today').style.opacity = 0;
      setCap(t, 'The next ten steps are already planned.').catch(() => {});
      cam(camFinal(0), 2.5); apply(0, .8, .13, .3);
      steps.forEach((st, n) => { if (n) draw(st, .7, .3 + (n - 1) * .13); });
      band.style.opacity = 1; ruler.style.opacity = 1; chip.style.opacity = 1;
      for (let k = 1; k <= AHEAD; k++) { await wait(170, t); chipSet('p', k); }
      await wait(2500 - 1700 + 900, t);
      // beat 3: the work moves forward
      setCap(t, 'Work moves forward. The plan stays ten steps ahead.').catch(() => {});
      for (let a = 0; a < SLIDE.length; a++) {
        await work(a, t);
        await wait(250, t);
        const dur = await slide(a, t);
        if (a < SLIDE.length - 1) { /* next step starts running while the slide settles */ }
        else {
          const st = steps.get(a + 1); st.cards.forEach(c => c.el.classList.add('run'));
          setCap(t, 'You never run out of plan.').catch(() => {});
          await Promise.all(st.cards.map((c, i) => fill(c, 0, 2, 300 + i * 80, t)));
          await wait(3000, t);
        }
      }
      stage.style.opacity = 0; cap.style.opacity = 0;
      await wait(900, t);
    }
  }
  function still() {
    build(); const A = 5;
    for (let n = 0; n <= A + AHEAD; n++) makeStep(n);
    for (let n = 0; n < A; n++) { const s = steps.get(n); s.cards.forEach(c => c.sq.forEach(q => q.classList.add('on'))); finish(s); }
    steps.get(A).cards.forEach((c, i) => { c.el.classList.add('run'); c.sq.slice(0, 2).forEach(q => q.classList.add('on')); });
    steps.forEach(st => st.wiresIn.forEach(p => { p.style.strokeDashoffset = 0; }));
    cam(camFinal(A), 0); apply(A, 0, 0, 0); band.style.opacity = 1; ruler.style.opacity = 1; chip.style.opacity = 1;
    chipSet('p', AHEAD); cap.textContent = 'You never run out of plan.';
  }
  if (reduced) return still();
  build();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
