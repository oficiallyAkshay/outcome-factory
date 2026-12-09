// Questions are the centre: a wall of real question cards, every kind at once, answered around one goal.
(() => {
  const root = document.querySelector('.asking');
  if (!root || !window.AppUI) return;
  const U = window.AppUI;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const base = new URL('../assets/', document.currentScript ? document.currentScript.src : location.href).href;
  const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  const $ = (s, r = root) => r.querySelector(s);
  const stage = $('.ak-stage'), fit = $('.ak-fit'), wall = $('.ak-wall'), cap = $('.ak-cap');
  const gs = $('.ak-gs'), gpill = $('.ak-gpill'), cnt = $('.ak-cnt'), cells = $('.ak-cells');
  const PHR = ['The game', 'from my page', 'is live', 'on the', 'App Store'];
  const NEED = [1, 2, 1, 1, 2];
  const MAP = { A: 0, B: 1, D: 1, G: 2, F: 3, E: 4, C: 4 };
  const ORDER = ['A', 'B', 'D', 'G', 'F', 'E', 'C'];
  const COLS = [['A', 'E'], ['B', 'C'], ['D', 'G'], ['F']];
  const TYPED = 'A tiny climb you finish on the bus.';
  const DEFS = {
    A: { label: 'Pick one', q: { kind: 'single', id: 'OF-51', title: 'Should the game cost money up front, or be free with one purchase inside?', suggestion: 'A',
      choices: [{ label: 'Free, pay once inside', pros: ['9 of 10 games like yours do this', 'More people try it'], cons: ['Needs a purchase screen'] }, { label: 'Pay up front', pros: ['Simplest'], cons: ['Fewer downloads'] }, { label: 'Free for now' }] }, ans: 'A' },
    B: { label: 'Pick several', q: { kind: 'multi', id: 'OF-52', title: 'Which devices must it run on at launch?', suggestion: 'A',
      choices: ['iPhones from 2019 on', 'iPad', 'Older iPhones', 'Mac'] }, ans: ['A', 'B'] },
    C: { label: 'Your own words', q: { kind: 'text', id: 'OF-53', title: 'In one line, what is this game?' } },
    D: { label: 'Look and choose', q: { kind: 'single', id: 'OF-54', title: 'Which look is your game?', choices: ['Pen sketch', 'Pixel', 'Painted'],
      files: [{ name: 'Pen sketch', image: true, href: base + 'sketch-s.jpg' }, { name: 'Pixel', image: true, href: base + 'pixel.png' }, { name: 'Painted', image: true, href: base + 'game-s.jpg' }] }, ans: 'C' },
    E: { label: 'One step for you', q: { kind: 'single', id: 'OF-55', title: 'Apple needs you to accept one agreement. Only the account owner can.', lines: ['Open App Store Connect and press Agree'], suggestion: 'A', choices: [{ label: 'Done' }, { label: 'I cannot do this' }] }, ans: 'A' },
    F: { label: 'Approve before it goes out', q: { kind: 'single', id: 'OF-56', title: 'These release notes go out to everyone. Send them?', context: 'The Climb 1.0. Eight levels. No ads.', suggestion: 'A',
      choices: [{ label: 'Approve', detail: 'Let these notes go out.' }, { label: 'Hold them back', detail: 'Nothing is sent.' }] }, ans: 'A' },
    G: { label: 'Go on or stop', q: { kind: 'cap', id: 'OF-57', title: 'Three tries at a smooth level 8 and it still stutters. Keep going?', suggestion: 'Ship without level 8',
      choices: [{ label: 'Ship without level 8', detail: 'Seven levels pass every check' }, { label: 'Keep going', detail: 'Three more tries' }] }, ans: 'Ship without level 8' },
  };

  let cards = {}, done = {}, got = [0, 0, 0, 0, 0], paused = false, nAns = 0, countNow = 0;
  const mobile = () => matchMedia('(max-width: 819px)').matches;

  function build() {
    wall.replaceChildren(); cards = {}; done = {}; got = [0, 0, 0, 0, 0]; nAns = 0;
    const cols = mobile() ? [ORDER] : COLS;
    cols.forEach((ids) => {
      const col = el('div', 'ak-col'); wall.append(col);
      ids.forEach((k) => {
        const d = DEFS[k], q = U.question(Object.assign({ as: 'node' }, d.q));
        const c = el('div', 'ak-c'); c.dataset.k = k;
        const h = el('div', 'ak-nh'); h.append(el('b', null, d.label), el('span', 'ak-st', ''));
        c.append(h, q.el); col.append(c);
        cards[k] = { c, q, st: h.lastChild, note: q.el.querySelector('textarea') };
        const send = q.el.querySelector('.qadd');
        send.addEventListener('click', () => { if (!done[k]) { paused = true; answered(k, true); } });
      });
    });
    gs.replaceChildren();
    PHR.forEach((p, i) => { const s = el('span', 'ak-ph', p); gs.append(s, document.createTextNode(i < PHR.length - 1 ? ' ' : '')); });
    phrases(); setCount(0, true); gpill.className = 'pill warn ak-gpill'; gpill.lastChild.textContent = '0 of 7 answered';
    cap.classList.remove('on'); root.classList.remove('ak-clear');
    cells.replaceChildren(); for (let i = 0; i < 41; i++) cells.append(U.railCell('n'));
    layout();
  }
  function phrases() {
    [...gs.querySelectorAll('.ak-ph')].forEach((s, i) => {
      const f = Math.min(1, got[i] / NEED[i]);
      s.style.filter = 'blur(' + (6 * (1 - f)).toFixed(1) + 'px)'; s.style.opacity = (0.3 + 0.7 * f).toFixed(2);
    });
  }
  function setCount(n, instant) {
    const from = countNow; countNow = n;
    cells.childNodes.forEach((c, i) => { c.className = 'c ' + (i < n ? 'd' : 'n'); });
    if (instant || reduced) { cnt.textContent = n; return; }
    const t0 = performance.now();
    const f = (t) => { const p = Math.min(1, (t - t0) / 700); cnt.textContent = Math.round(from + (n - from) * p); if (p < 1 && countNow === n) requestAnimationFrame(f); };
    requestAnimationFrame(f);
  }
  function layout() {
    if (mobile()) { stage.style.transform = ''; fit.style.height = ''; return; }
    const s = Math.min(1, fit.clientWidth / 1280);
    stage.style.transform = 'scale(' + s + ')';
    fit.style.height = Math.ceil(stage.offsetHeight * s) + 'px';
  }
  function answered(k, byUser) {
    if (done[k]) return; done[k] = true;
    const x = cards[k]; x.c.classList.add('ak-sent'); x.st.textContent = 'Answered';
    got[MAP[k]]++; nAns++; phrases();
    gpill.lastChild.textContent = nAns + ' of 7 answered';
    setCount(Math.round(41 * nAns / 7));
    if (nAns === 7) finish();
  }
  function finish() {
    root.classList.add('ak-clear'); gpill.className = 'pill ak-gpill'; gpill.lastChild.textContent = 'Clear';
    cap.classList.add('on'); setCount(41);
  }
  async function tick(ms, ok) {
    let t = 0; while (t < ms) { if (!ok()) throw 0; await new Promise((r) => setTimeout(r, 40)); if (!paused) t += 40; }
    if (!ok()) throw 0;
  }
  async function answer(k, ok) {
    const x = cards[k], d = DEFS[k];
    if (mobile()) wall.scrollTo({ left: x.c.offsetLeft - wall.offsetLeft - 16, behavior: 'smooth' });
    if (k === 'C') {
      for (let i = 1; i <= TYPED.length; i++) { x.q.setNote(TYPED.slice(0, i)); await tick(22, ok); }
    } else { x.q.pick(d.ans); await tick(350, ok); }
    if (done[k]) return;
    x.q.pressSend(); await tick(250, ok);
    answered(k);
    await tick(450, ok);
  }
  async function loop(ok) {
    try {
      while (ok()) {
        paused = false; build(); wall.classList.remove('out');
        const order = mobile() ? ORDER : COLS.flat();
        order.forEach((k, i) => setTimeout(() => cards[k] && cards[k].c.classList.add('in'), 120 + (mobile() ? 0 : i * 90)));
        await tick(1300, ok);
        for (const k of ORDER) { if (!done[k]) await answer(k, ok); else await tick(500, ok); }
        await tick(3200, ok);
        wall.classList.add('out'); await tick(650, ok);
      }
    } catch (e) { /* left the screen */ }
  }
  function still() {
    build(); Object.values(cards).forEach((x) => x.c.classList.add('in'));
    ['A', 'B', 'D', 'G'].forEach((k) => { const x = cards[k]; x.q.pick(DEFS[k].ans); answered(k); });
    cap.classList.add('on'); cnt.textContent = 23;
  }
  wall.addEventListener('pointerenter', () => { if (!mobile()) paused = true; }, true);
  wall.addEventListener('pointerleave', () => { paused = false; });
  addEventListener('resize', layout); new ResizeObserver(layout).observe(stage);
  if (reduced) { still(); return; }
  let gen = 0, live = false;
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !live) { live = true; const g = ++gen; loop(() => live && g === gen); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
