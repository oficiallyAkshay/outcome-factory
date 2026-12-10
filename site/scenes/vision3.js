// Scene 3: Where your day went. Ten things move; three need you. The rest of the strip is yours.
(function () {
  const root = document.querySelector('.vision3'); if (!root) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); if (c) e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const sv = (n, a, p) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); p.appendChild(e); return e; };
  let token = 0;
  const frame = ms => new Promise(r => setTimeout(r, ms));

  // Card layout: 4 columns, rows in units of 95px.
  const CX = [85, 391, 697, 1003], RY = r => 56 + r * 95, CW = 188, CH = 64;
  const BX = 150, BW = 1080, SWEEP = 16, PRE = 1.8, CHIPW = 92;
  // id, title, column, row, squares, needs, start, duration, [dependencies]
  const CARDS = [
    ['A', 'Draw the levels', 0, 1.5, 4, 0, .3, 1.2, []],
    ['C', 'Pick the look', 1, 0, 3, 1, 2.0, 0, ['A']],
    ['D', 'Build level one', 1, 1.5, 4, 0, 1.6, 3.0, ['A']],
    ['B', 'Add sound', 1, 3, 3, 0, 1.6, 2.4, ['A']],
    ['G', 'Store page', 2, 0, 4, 0, 3.4, 2.6, ['C']],
    ['E', 'Playtest', 2, 1.5, 5, 0, 4.7, 7.2, ['D', 'B']],
    ['F', 'Approve the trailer', 2, 3, 4, 1, 7.1, 0, ['D', 'B']],
    ['H', 'Set the price', 3, 0, 3, 1, 12.4, 0, ['E', 'G']],
    ['I', 'Send to Apple', 3, 1.5, 4, 0, 12.0, 3.2, ['E', 'F', 'G']],
    ['J', 'Tell the press', 3, 3, 4, 0, 8.4, 3.6, ['F']]
  ];
  const caps = { a: 'Ten things to do today.', b: 'It works through the day.', c: 'It calls you three times.', d: 'You touched 3. All 10 moved.' };
  const timeX = s => BX + Math.min(1, Math.max(0, s / SWEEP)) * BW;
  const clockText = s => { const m = 540 + Math.min(1, s / SWEEP) * 540, h = Math.floor(m / 60), mi = Math.floor((m % 60) / 5) * 5; return (h > 12 ? h - 12 : h) + ':' + String(mi).padStart(2, '0') + (h >= 12 ? ' pm' : ' am'); };

  let stage, world, cap, S;
  function build() {
    root.innerHTML = '';
    stage = mk('v3-stage', root); world = mk('v3-world', stage); cap = mk('v3-cap', root);
    stage.setAttribute('role', 'img'); stage.setAttribute('aria-label', 'An animation: ten pieces of work run through a day while you are called for only three of them.');
    const wsvg = sv('svg', { class: 'v3-svg', viewBox: '0 0 1280 560' }, world), lsvg = sv('svg', { class: 'v3-svg', viewBox: '0 0 1280 560' }, world);
    const cards = {};
    CARDS.forEach(([id, title, c, r, n, needs, st, du, deps]) => {
      const el = mk('v3-card', world); el.style.left = CX[c] + 'px'; el.style.top = RY(r) + 'px';
      mk('v3-t', el, title); const sq = mk('v3-sqs', el); const sqs = []; for (let i = 0; i < n; i++) sqs.push(mk('v3-sq', sq));
      mk('v3-need', el, 'Needs you'); mk('v3-ck', el);
      cards[id] = { id, title, el, sqs, x: CX[c], y: RY(r), needs, st, du, deps, out: [] };
    });
    const wires = [];
    CARDS.forEach(([id,,,,,,,, deps]) => deps.forEach(d => {
      const a = cards[d], b = cards[id], x1 = a.x + CW, y1 = a.y + CH / 2, x2 = b.x, y2 = b.y + CH / 2, k = Math.max(50, Math.abs(x2 - x1) / 2);
      const p = sv('path', { class: 'v3-w', d: `M${x1} ${y1} C${x1 + k} ${y1} ${x2 - k} ${y2} ${x2} ${y2}` }, wsvg); a.out.push(p);
    }));
    const count = mk('v3-count', world);
    // the strip
    mk('v3-sline', world); mk('v3-title', world, 'Your day'); mk('v3-band', world);
    for (let i = 0; i <= 9; i++) {
      const x = BX + i / 9 * BW, h = 9 + i;
      const t = mk('v3-tick', world); t.style.left = x + 'px';
      const l = mk('v3-hr', world, (h > 12 ? h - 12 : h) + (h >= 12 ? ' pm' : ' am')); l.style.left = x + 'px';
    }
    // empty parts of the day, drawn once the chips are known
    const chipT = CARDS.filter(c => c[5]).map(c => c[6]);
    const edges = [[BX, timeX(chipT[0])]];
    chipT.forEach((t, i) => edges.push([timeX(t) + CHIPW, i + 1 < chipT.length ? timeX(chipT[i + 1]) : BX + BW]));
    edges.forEach(([a, b]) => { const f = mk('v3-free', world); f.style.left = a + 'px'; f.style.width = (b - a) + 'px'; mk(null, f, 'yours', 'span'); });
    const chips = {};
    CARDS.filter(c => c[5]).forEach(c => { const ch = mk('v3-chip', world, c[1]); ch.style.left = timeX(c[6]) + 'px'; chips[c[0]] = ch; });
    const play = mk('v3-play', world), clock = mk('v3-clock', play, '9:00 am');
    const cur = mk('v3-cur', world); cur.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 17 L7 13.5 L10 20 L12.6 18.8 L9.7 12.6 L15 12.4 Z" fill="#F7F8F8" stroke="#050505" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    S = { cards, chips, lsvg, count, play, clock, cur, touched: 0 };
    fit(); setCount(); play.style.transform = `translateX(${BX}px)`;
  }
  function fit() { if (!stage) return; const k = Math.min(1, stage.clientWidth / 1280); world.style.transform = `scale(${k})`; stage.style.height = (560 * k) + 'px'; }
  addEventListener('resize', fit);
  const doneCount = () => Object.values(S.cards).filter(c => c.el.classList.contains('done')).length;
  function setCount() { S.count.innerHTML = `You touched: ${S.touched} <i>·</i> Moved: ${doneCount()} of 10`; }
  function say(t) { if (cap.textContent === t) return; cap.style.opacity = 0; setTimeout(() => { cap.textContent = t; cap.style.opacity = 1; }, 300); }

  function finish(c) { c.el.classList.remove('run', 'need'); c.el.classList.add('done'); c.sqs.forEach(q => q.classList.add('f')); c.out.forEach(p => p.classList.add('on')); setCount(); }
  function events() {
    const ev = []; const at = (t, fn) => ev.push({ t, fn });
    CARDS.forEach(([id,,,,n,needs,st,du]) => {
      const c = S.cards[id];
      if (!needs) {
        at(st, () => c.el.classList.add('run'));
        c.sqs.forEach((q, i) => at(st + (i + 1) * du / n - .01 - (i === n - 1 ? 0 : 0), () => q.classList.add('f')));
        at(st + du + .3, () => finish(c));
      } else {
        const T = st, ch = S.chips[id], r = c.el, ccx = timeX(T) + CHIPW / 2;
        at(T, () => {
          r.classList.add('need'); ch.classList.add('on');
          const x1 = ccx, y1 = 466, x2 = c.x + CW / 2, y2 = c.y + CH, p = sv('path', { class: 'v3-l', d: `M${x1} ${y1} C${x1} ${y1 - 70} ${x2} ${y2 + 70} ${x2} ${y2}` }, S.lsvg), L = p.getTotalLength();
          p.style.strokeDasharray = L; p.style.strokeDashoffset = L; p.getBoundingClientRect(); p.style.strokeDashoffset = 0; c.link = p;
          S.cur.style.transition = 'none'; S.cur.style.transform = `translate(${ccx}px,${484}px)`; S.cur.style.opacity = 0; S.cur.getBoundingClientRect(); S.cur.style.transition = '';
        });
        at(T + .2, () => { S.cur.style.opacity = 1; });
        at(T + .3, () => { S.cur.style.transform = `translate(${c.x + CW - 50}px,${c.y + CH - 30}px)`; });
        at(T + 1.0, () => { S.cur.classList.add('press'); });
        at(T + 1.1, () => { S.cur.classList.remove('press'); r.classList.remove('need'); r.classList.add('run'); S.touched++; setCount(); });
        c.sqs.forEach((q, i) => at(T + 1.2 + i * .14, () => q.classList.add('f')));
        at(T + 1.7, () => { finish(c); S.cur.style.opacity = 0; });
        at(T + 2.0, () => { c.link.style.opacity = 0; });
        at(T + 2.8, () => c.link.remove());
      }
    });
    at(-PRE + .01, () => say(caps.a)); at(0.05, () => say(caps.b)); at(2.0, () => say(caps.c));
    at(SWEEP, () => { stage.classList.add('v3-on'); say(caps.d); });
    return ev.sort((a, b) => a.t - b.t);
  }

  async function loop(t) {
    for (;;) {
      build(); cap.textContent = ''; cap.style.opacity = 1;
      const ev = events(), t0 = performance.now(); let i = 0;
      const END = SWEEP + 4.2;
      await new Promise((res, rej) => {
        const tick = now => {
          if (t !== token) return rej(new Error('stop'));
          const s = (now - t0) / 1000 - PRE;
          while (i < ev.length && ev[i].t <= s) ev[i++].fn();
          const x = timeX(Math.max(0, s)); S.play.style.transform = `translateX(${x}px)`; S.clock.textContent = clockText(Math.max(0, s));
          if (x > BX + BW - 60) S.clock.style.transform = 'translateX(-70px)';
          if (s > SWEEP + 3.4) stage.style.opacity = 0;
          if (s >= END) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await frame(150);
    }
  }
  function still() {
    build(); stage.classList.add('v3-still', 'v3-on'); cap.textContent = caps.d;
    CARDS.forEach(c => { S.cards[c[0]].el.classList.add('done'); S.cards[c[0]].sqs.forEach(q => q.classList.add('f')); if (c[5]) { S.chips[c[0]].classList.add('on'); S.touched++; } });
    S.cards.A.el.classList.add('done'); setCount(); S.play.style.transform = `translateX(${BX + BW}px)`; S.clock.textContent = '6:00 pm'; S.clock.style.transform = 'translateX(-70px)';
    Object.values(S.cards).forEach(c => c.out.forEach(p => p.classList.add('on')));
  }
  if (reduced) return still();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(root);
})();
