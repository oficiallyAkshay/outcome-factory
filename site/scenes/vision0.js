// Vision 0: the Someday list. Six dusty lines lift off an old notes page and become a work graph (same elements, FLIP-style),
// grow done-when lines, ask a question, learn a taste, and finish. One IIFE, plain DOM + CSS transitions.
(function () {
  const host = document.querySelector('.vision0'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const speed = Number(new URLSearchParams(location.search).get('slow')) || 1;
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms * speed));
  const later = (fn, ms, t) => setTimeout(() => { if (t === token) fn(); }, ms * speed);
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const px = (e, o) => { for (const k in o) e.style[k] = typeof o[k] === 'number' && k !== 'opacity' ? o[k] + 'px' : o[k]; return e; };
  const flush = e => e.offsetWidth;
  const NS = 'http://www.w3.org/2000/svg';

  const CW = 236, CH = 52, TALL = 124, COLX = [24, 343, 661, 980];
  const ITEMS = [
    { old: 'Make my own website', date: 'Mar 2021', t: 'My website', col: 0, y: 198, from: null, l: ['It is live at my own name', 'It shows my best work'] },
    { old: 'Start the newsletter', date: 'Jun 2021', t: 'The newsletter', col: 1, y: 38, from: 0, l: ['People can join from the site', 'The first issue is out'] },
    { old: 'Open a shop for my prints', date: 'Jan 2022', t: 'The print shop', col: 1, y: 358, from: 0, l: ['Five prints are for sale', 'A test order arrives'] },
    { old: 'Turn my notes into a course', date: 'Sep 2022', t: 'The course', col: 2, y: 38, from: 1, l: ['Six lessons are recorded', 'Ten readers have bought it'] },
    { old: 'Start the podcast', date: 'Feb 2023', t: 'The podcast', col: 2, y: 358, from: 1, l: ['Three episodes are out', 'It is in the podcast apps'] },
    { old: 'Write the book', date: 'Nov 2023', t: 'The book', col: 3, y: 198, from: 3, l: ['The draft is finished', 'It is on sale'] },
  ];
  const CAPS = ['Everyone has this list.', 'Outcome Factory puts it in order: what has to come first.', 'It works out what done means for each one.',
    'It asks you only what you alone can decide.', 'It learns your taste, so next time it does not have to ask.', 'The list you never got to. Done, the way you would do it.'];
  const SHEET = { x: 438, y: 118, w: 364, h: 40, step: 62 };
  const Q = { w: 320, h: 156 };
  let S, stage, cap, capT = 0;

  function setCap(txt) {
    const n = ++capT; cap.style.opacity = 0;
    setTimeout(() => { if (n === capT) { cap.textContent = txt; cap.style.opacity = 1; } }, reduced ? 0 : 300);
  }
  function fit() {
    if (!S) return;
    const w = stage.clientWidth, h = stage.clientHeight, s = Math.min(w / 1240, h / 520);
    S.world.style.transform = `translate(${(w - 1240 * s) / 2}px,${(h - 520 * s) / 2}px) scale(${s})`;
  }

  function build() {
    host.innerHTML = '';
    stage = mk('v0-stage', host); cap = mk('v0-cap', host);
    stage.setAttribute('role', 'img'); stage.setAttribute('aria-label', 'An animation: an old Someday list is lifted into an ordered work graph, broken into done-when lines, asks one question, learns your taste, and gets done.');
    stage.classList.toggle('v0-still', reduced);
    const world = mk('v0-world', stage);
    S = { world };
    // the old sheet
    const sheet = mk('v0-sheet', world); S.sheet = sheet;
    mk('v0-sh', sheet, 'Someday'); mk('v0-rule', sheet);
    const web = document.createElementNS(NS, 'svg'); web.setAttribute('class', 'v0-web'); web.setAttribute('viewBox', '0 0 120 110');
    web.innerHTML = '<g stroke="rgba(200,190,170,.2)" fill="none" stroke-width="1"><path d="M119 0 L8 6"/><path d="M119 0 L34 62"/><path d="M119 0 L96 100"/><path d="M104 1 Q96 22 92 30 Q85 38 70 42"/><path d="M82 2 Q72 24 62 36 Q52 46 28 52"/><path d="M60 4 Q50 20 36 28"/><path d="M118 20 Q110 34 100 38"/><path d="M116 44 Q108 58 98 64"/></g>';
    sheet.appendChild(web);
    // dust specks over the old list
    const dust = mk('v0-dust', world); S.dust = dust;
    for (let i = 0; i < 44; i++) {
      const d = mk('', dust), z = 1 + Math.random() * 2;
      px(d, { left: Math.random() * 420, top: Math.random() * 480, width: z, height: z, opacity: .15 + Math.random() * .55, animationDuration: (16 + Math.random() * 16) + 's', animationDelay: -Math.random() * 16 + 's' });
      d.style.setProperty('--dx', (Math.random() * 30 - 15) + 'px'); d.style.setProperty('--dy', (Math.random() * 24 - 8) + 'px');
    }
    // wires
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'v0-wires'); svg.setAttribute('viewBox', '0 0 1240 520'); world.appendChild(svg);
    S.wires = ITEMS.map((it, i) => {
      if (it.from == null) return null;
      const a = ITEMS[it.from], x1 = COLX[a.col] + CW, y1 = a.y + 26, x2 = COLX[it.col], y2 = it.y + 26, c = Math.max(50, Math.abs(x2 - x1) / 2);
      const p = document.createElementNS(NS, 'path'); p.setAttribute('d', `M${x1} ${y1} C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`);
      svg.appendChild(p); const L = p.getTotalLength(); p.style.strokeDasharray = L; p.style.strokeDashoffset = L; p.L = L; return p;
    });
    // the taste corner
    S.kh = mk('v0-kh', world, 'What it knows about you');
    // question cards (behind the cards, they slide out from them)
    S.q = mkQ(world, 'Which look for your site?', false);
    S.g = mkQ(world, 'Which look for the newsletter?', true);
    // cards: the same element as the line on the sheet
    S.cards = ITEMS.map((it, i) => {
      const c = mk('v0-c', world);
      c.o = mk('o', c, it.old); c.t = mk('t', c, it.t); c.d = mk('d', c, it.date); c.sq = mk('sq', c);
      c.v0dw = mk('v0dw', c, 'DONE WHEN'); c.l1 = mk('l l1', c, it.l[0]); c.l2 = mk('l l2', c, it.l[1]);
      c.k1 = mk('ck k1', c); c.k2 = mk('ck k2', c); c.lk = mk('lk', c, 'Like your site');
      px(c, { left: SHEET.x, top: SHEET.y + i * SHEET.step, width: SHEET.w, height: SHEET.h });
      return c;
    });
    S.link = document.createElementNS(NS, 'svg'); S.link.setAttribute('class', 'v0-link'); S.link.setAttribute('viewBox', '0 0 1240 520');
    S.link.innerHTML = '<path d="M0 0"/>'; world.appendChild(S.link); S.linkP = S.link.firstChild;
    S.cur = mk('v0-cur', world);
    S.cur.innerHTML = '<svg viewBox="0 0 22 22" width="22" height="22"><path d="M3 2 L3 17 L7 13 L10 20 L13 19 L10 12 L16 12 Z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    S.pills = [];
    fit();
  }
  function mkQ(world, title, ghost) {
    const q = mk('v0-q' + (ghost ? ' ghost' : ''), world), inn = mk('v0-qin', q); q.inn = inn;
    mk('v0-qt', inn, title);
    q.opts = [['warm', 'Warm and plain'], ['bold', 'Bold and loud'], ['dark', 'Dark and sleek']].map(([k, l], i) => {
      const o = mk('opt', inn); px(o, { left: 14 + i * 102 });
      const th = mk('th ' + k, o); mk('', th, null, 'i'); mk('', th, null, 'b'); mk('', th, null, 'u');
      mk('v0lb', o, l); mk('cb', o); return o;
    });
    return q;
  }
  const geo = (c, x, y, w, h) => px(c, { left: x, top: y, width: w, height: h });
  const cardGeo = (i, h) => [COLX[ITEMS[i].col], ITEMS[i].y, CW, h || CH];
  const shut = (q, i) => { geo(q, ...cardGeo(i, TALL)); q.classList.remove('open'); };
  const openQ = (q, x, y) => { geo(q, x, y, Q.w, Q.h); q.classList.add('open'); };

  function dustFall(c, t) {
    const x0 = parseFloat(c.style.left), y0 = parseFloat(c.style.top);
    for (let i = 0; i < 7; i++) {
      const d = mk('v0-fall', S.world); px(d, { left: x0 + 10 + Math.random() * 280, top: y0 + 14 + Math.random() * 14, opacity: .8 });
      flush(d); d.style.transform = `translate(${Math.random() * 30 - 15}px,${40 + Math.random() * 60}px)`; d.style.opacity = 0;
      later(() => d.remove(), 1500, t);
    }
  }
  function lift(i, t) {
    const c = S.cards[i];
    c.classList.add('lit'); dustFall(c, t);
    later(() => { geo(c, ...cardGeo(i)); c.classList.add('g'); }, 450, t);
    if (S.wires[i]) later(() => { S.wires[i].style.strokeDashoffset = 0; }, 800, t);
  }
  const grow = i => { const c = S.cards[i]; c.style.height = TALL + 'px'; c.classList.add('tall'); };
  const tick = (i, n) => S.cards[i]['k' + n].classList.add('on');
  function finish(i, t) {
    const c = S.cards[i]; c.classList.remove('run'); tick(i, 1);
    later(() => tick(i, 2), 350, t);
    later(() => { c.classList.add('done'); S.wires.forEach((w, j) => { if (w && ITEMS[j].from === i) w.classList.add('go'); }); }, 750, t);
  }
  const run = i => S.cards[i].classList.add('run');
  function mkPill(txt) { const p = mk('v0-pill', S.world, txt); S.pills.push(p); return p; }
  function emerge(p, cx, cy, slotY) { // appear at (cx,cy) as a pill, then settle in the corner
    px(p, { left: cx - p.offsetWidth / 2, top: cy - 15 }); p.style.opacity = 1; flush(p);
    later(() => px(p, { left: 24, top: slotY }), 200, token);
  }

  // end state, drawn without motion
  function final() {
    S.sheet.style.opacity = 0; S.dust.style.opacity = 0;
    S.cards.forEach((c, i) => { geo(c, ...cardGeo(i, TALL)); c.classList.add('lit', 'g', 'tall', 'done'); c.k1.classList.add('on'); c.k2.classList.add('on'); S.wires[i] && (S.wires[i].style.strokeDashoffset = 0, S.wires[i].classList.add('go')); });
    S.cards[1].lk.classList.add('on'); S.kh.style.opacity = 1;
    ['Warm and plain', 'Short sentences'].forEach((x, k) => { const p = mkPill(x); px(p, { left: 24, top: 42 + k * 38 }); p.style.opacity = 1; });
    setCap(CAPS[5]);
  }

  async function loop(t) {
    for (;;) {
      build(); stage.style.opacity = 0; flush(stage); stage.style.opacity = 1; setCap(CAPS[0]);
      await wait(3800, t);
      // 2. it lifts them out
      setCap(CAPS[1]); S.dust.style.opacity = 0;
      for (let i = 0; i < 6; i++) { lift(i, t); await wait(780, t); }
      await wait(500, t); S.sheet.style.opacity = 0; await wait(700, t);
      // 3. what done means
      setCap(CAPS[2]);
      for (let i = 0; i < 6; i++) { grow(i); await wait(620, t); }
      await wait(1500, t);
      // 4. it asks
      setCap(CAPS[3]);
      const web = S.cards[0]; run(0); await wait(900, t);
      web.classList.remove('run'); web.classList.add('ask');
      shut(S.q, 0); flush(S.q); const qx = 276, qy = 182; openQ(S.q, qx, qy);
      await wait(1400, t);
      const o1 = S.q.opts[0], tx = qx + 1 + o1.offsetLeft + 52, ty = qy + 1 + o1.offsetTop + 30;
      px(S.cur, { left: qx + 300, top: qy + 150 }); flush(S.cur); S.cur.style.opacity = 1; flush(S.cur);
      px(S.cur, { left: tx, top: ty }); await wait(1150, t);
      S.cur.classList.add('click'); await wait(160, t); S.cur.classList.remove('click');
      o1.classList.add('sel'); S.q.opts.slice(1).forEach(o => o.classList.add('dim')); await wait(700, t);
      // 5. it learns your taste: the answer lifts out of the card and the card folds shut
      setCap(CAPS[4]); S.cur.style.opacity = 0;
      const p1 = mkPill('Warm and plain'); const lb = o1.querySelector('.v0lb');
      px(p1, { left: qx + 1 + o1.offsetLeft + 46 - 60, top: qy + 1 + o1.offsetTop + 60 - 7 }); flush(p1); p1.style.opacity = 1; flush(p1);
      S.kh.style.opacity = 1;
      shut(S.q, 0); web.classList.remove('ask'); web.classList.add('run'); tick(0, 1);
      later(() => px(p1, { left: 24, top: 42 }), 120, t);
      await wait(1500, t);
      tick(0, 2); await wait(500, t); web.classList.remove('run'); web.classList.add('done'); S.wires.forEach((w, j) => { if (w && ITEMS[j].from === 0) w.classList.add('go'); });
      run(1); run(2); await wait(1000, t);
      // the newsletter starts to ask the same thing, and answers itself
      const gx = 343, gy = 182; shut(S.g, 1); flush(S.g); openQ(S.g, gx, gy);
      await wait(1500, t);
      p1.classList.add('pulse');
      const a = p1.offsetWidth, d = `M${24 + a} ${57} C${24 + a + 90} ${57} ${gx - 60} ${gy + 20} ${gx + 8} ${gy + 14}`;
      S.linkP.setAttribute('d', d); const L = S.linkP.getTotalLength(); S.linkP.style.transition = 'none'; S.linkP.style.strokeDasharray = '3 4'; S.linkP.style.opacity = 0; flush(S.linkP); S.linkP.style.transition = 'opacity .6s'; S.linkP.style.opacity = 1;
      await wait(900, t);
      S.g.opts[0].classList.add('sel'); S.g.opts.slice(1).forEach(o => o.classList.add('dim')); await wait(800, t);
      S.linkP.style.opacity = 0; shut(S.g, 1); S.cards[1].lk.classList.add('on'); p1.classList.remove('pulse');
      const p2 = mkPill('Short sentences');
      later(() => emerge(p2, COLX[1] + CW - 56, ITEMS[1].y + 54, 80), 500, t);
      await wait(2000, t);
      // 6. the list, done
      setCap(CAPS[5]);
      finish(1, t); finish(2, t); await wait(1000, t);
      run(3); run(4); await wait(1200, t);
      finish(3, t); finish(4, t); await wait(1000, t);
      run(5); await wait(1200, t);
      finish(5, t); await wait(3800, t);
      stage.style.opacity = 0; cap.style.opacity = 0; await wait(900, t);
    }
  }
  const mount = () => { build(); final(); };
  addEventListener('resize', fit);
  if (reduced) return mount();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
