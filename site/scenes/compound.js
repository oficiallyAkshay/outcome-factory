// Hero: one card that reshapes through every level. Ticket, done-when line, outcome, compound outcome, and again.
// The card is one element for the whole loop. Nothing is swapped: parts inside it move, and the frame grows or shrinks around them.
(function () {
  const root = document.querySelector('.compound .cp-stage'); if (!root) return;
  const rail = [...document.querySelectorAll('.compound .cp-rail li')], cap = document.querySelector('.compound .cp-cap');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const speed = Number(new URLSearchParams(location.search).get('slow')) || 1;
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms * speed));
  const mk = (c, p, txt) => { const e = document.createElement('div'); e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const st = (e, s) => { for (const k in s) e.style[k] = typeof s[k] === 'number' && k !== 'opacity' ? s[k] + 'px' : s[k]; return e; };
  const flush = e => e.offsetWidth;

  const KID = 74, STEP = 52; // first kid row's top, and the distance between kid rows
  let S;

  function build() {
    root.innerHTML = '';
    root.classList.toggle('mo-still', reduced);
    root.style.setProperty('--mo-s', Math.max(.5, Math.min(1.35, root.clientWidth / 760)).toFixed(3));
    const lab = mk('mo-lab', root), lb = document.createElement('b'), ls = document.createElement('span'); lab.append(lb, ls);
    const F = mk('mo-f', mk('mo-world', root));
    const tag = mk('mo-tag', F, 'Ticket'), tag2 = mk('mo-tag', F, 'Outcome');
    const rows = [0, 1, 2].map(i => { const r = mk('mo-row', F); r.lt = mk('mo-lt', r, ['The store page is ready for Apple', 'The game plays start to end', 'Twenty players finished level one'][i]); r.sq = [0, 1, 2].map(() => mk('mo-sq', r)); return r; });
    const tt = mk('mo-tt', rows[0], 'Draw the app icon');
    const h = mk('mo-h', F, 'The game is live on the App Store');
    const reach = mk('mo-reach', F);
    S = { lab, lb, ls, F, tag, tag2, rows, tt, h, reach, kids: null };
  }
  const frame = (w, h) => st(S.F, { left: -w / 2, top: -h / 2, width: w, height: h });
  async function label(t, title, sub, railAt, caption, lvl) {
    S.lab.style.opacity = 0;
    await wait(reduced ? 0 : 220, t);
    S.lb.textContent = title; S.ls.textContent = sub; S.lab.style.opacity = 1;
    rail.forEach((li, i) => { li.classList.toggle('on', i === railAt); li.classList.toggle('lit', i < railAt); });
    const sm = rail[4]?.querySelector('small'); if (sm) sm.textContent = lvl ? `Level ${lvl}` : '';
    if (cap) cap.textContent = caption;
  }
  async function swapTag(t, el, text) { el.style.opacity = 0; await wait(200, t); el.textContent = text; el.style.opacity = 1; }

  // Stage 1: the card is a ticket.
  function ticket() {
    const { tag, tag2, rows, tt, h, reach } = S;
    frame(340, 96); S.F.style.opacity = 1;
    st(tag, { left: 16, top: 16, opacity: 1 }); st(tag2, { left: 16, top: 16, opacity: 0 });
    st(h, { left: 16, top: 34, opacity: 0, transform: 'none' }); st(reach, { opacity: 0 });
    rows.forEach((r, i) => {
      st(r, { top: i ? 96 + i * 20 : 0, height: i ? 52 : 96, opacity: i ? 0 : 1, borderTopColor: 'transparent' });
      st(r.lt, { left: i ? 16 : 112, top: 16, opacity: i ? 1 : 0 });
      r.sq.forEach((s, j) => { s.className = 'mo-sq' + (i ? ' done' : ''); st(s, { right: i ? 16 + (2 - j) * 26 : 16, top: i ? 17 : 14, opacity: i || !j ? 1 : 0, transform: i || !j ? 'none' : 'scale(0)' }); });
    });
    st(tt, { left: 16, top: 44, opacity: 1, transform: 'none' });
  }
  // Stage 2: the same card is a done-when line. The ticket is now the first square on it.
  function line() {
    const { tag, rows, tt } = S, r = rows[0];
    frame(620, 56);
    st(tag, { top: 23 }); st(r, { height: 56 });
    st(tt, { opacity: 0, transform: 'translate(430px,-26px) scale(.2)' });
    r.lt.style.transitionDelay = '.45s'; st(r.lt, { opacity: 1, top: 18 });
    r.sq.forEach((s, j) => st(s, { right: 16 + (2 - j) * 26, top: 19 }));
  }
  // Stage 3: the same card is an outcome. The line is its first done-when line.
  function outcome() {
    const { tag, tag2, rows, h } = S;
    frame(620, 252);
    st(tag2, { opacity: 1 }); st(tag, { top: 72 }); st(h, { opacity: 1 });
    rows[0].lt.style.transitionDelay = '0s';
    rows.forEach((r, i) => { st(r, { top: 92 + i * 52, height: 52, opacity: 1, borderTopColor: ofc('23252a') }); st(r.lt, { left: 16, top: 16 }); r.sq.forEach(s => st(s, { top: 17 })); });
  }
  // Every stage after that: the card becomes one row of a bigger one. Its title drops into the first row, its insides fold away under it.
  function fold(title, kids) {
    const { F, tag, rows, reach } = S, old = S.kids, oldH = S.h;
    frame(620, KID + 3 * STEP + 4);
    st(reach, { opacity: 0 }); st(tag, { opacity: 0 });
    if (!old) rows.forEach(r => st(r, { top: KID, opacity: 0 }));
    else old.forEach(k => { st(k, { top: KID, opacity: 0 }); setTimeout(() => k.remove(), 1200 * speed); });
    st(oldH, { left: 28, top: KID + 10, transform: 'scale(.8)' });
    const boxes = [0, 1, 2].map(i => {
      const k = mk('mo-k', F); st(k, { top: KID + i * STEP + (i ? 14 : 0), opacity: 0 });
      if (i) mk('mo-kl', k, kids[i - 1]);
      k.sq = mk('mo-sq' + (i ? ' run' : ' done'), k);
      F.insertBefore(k, oldH); // the title that drops in sits over its row
      return k;
    });
    const nh = mk('mo-h', F, title); st(nh, { left: 16, top: 26, opacity: 0 });
    flush(nh);
    st(boxes[0], { opacity: 1 });
    S.h = nh; S.kids = [...boxes, oldH]; S.boxes = boxes;
  }
  async function fill(t, quick) {
    const [, b, c] = S.boxes;
    await wait(quick ? 350 : 500, t); st(S.h, { top: 34, opacity: 1 });
    await wait(quick ? 250 : 350, t); st(b, { top: KID + STEP, opacity: 1 });
    await wait(200, t); st(c, { top: KID + 2 * STEP, opacity: 1 });
    await wait(quick ? 450 : 700, t); b.sq.className = 'mo-sq done';
    await wait(quick ? 250 : 400, t); c.sq.className = 'mo-sq done';
    await wait(300, t); st(S.reach, { opacity: 1 });
  }

  async function loop(t) {
    for (;;) {
      build(); ticket(); S.F.style.opacity = 0; flush(S.F); S.F.style.opacity = 1;
      const sq = S.rows[0].sq;
      await label(t, 'Ticket', 'one piece of work', 0, 'One small piece of work.');
      sq[0].className = 'mo-sq run';
      await wait(1500, t); sq[0].className = 'mo-sq done';
      await wait(900, t);

      line(); swapTag(t, S.tag, 'Done when').catch(() => {});
      await label(t, 'Done when', 'what finished means', 1, 'That ticket is now one square on a line: what done means.');
      await wait(900, t);
      for (const j of [1, 2]) { st(sq[j], { opacity: 1, transform: 'none' }); sq[j].className = 'mo-sq run'; await wait(380, t); }
      await wait(500, t); sq[1].className = 'mo-sq done'; await wait(400, t); sq[2].className = 'mo-sq done';
      await wait(1300, t);

      outcome();
      await label(t, 'Outcome', 'a goal, met', 2, 'That line is now one line of an outcome.');
      await wait(1900, t); st(S.reach, { opacity: 1 });
      await wait(1500, t);

      fold('The game is out everywhere', ['Live on Google Play', 'A website that sells it']);
      swapTag(t, S.tag2, 'Compound outcome').catch(() => {});
      await label(t, 'Compound outcome', 'an outcome made of outcomes', 3, 'That outcome is now one piece of a bigger one.');
      await fill(t); await wait(1500, t);

      const more = [['A studio that ships a game a month', ['A second game is out', 'A third game is out'], 2000],
        ['A company that runs itself', ['Support answers in an hour', 'The books close themselves'], 1600],
        ['Whatever you dream next', ['The next idea', 'And the one after'], 3200]];
      for (let i = 0; i < more.length; i++) {
        const [title, kids, hold] = more[i], last = i === more.length - 1;
        fold(title, kids);
        await label(t, last ? 'There is no top' : '…and again', last ? 'it keeps adding up' : 'the same move, one level up', 4, last ? 'It keeps adding up. There is no top.' : 'And that one is a piece of the next.', 5 + i);
        await fill(t, true); await wait(hold, t);
      }
      S.F.style.opacity = 0; S.lab.style.opacity = 0;
      await wait(700, t);
    }
  }
  function still() { // reduced motion: the compound outcome, drawn once
    build(); ticket(); line(); outcome(); fold('The game is out everywhere', ['Live on Google Play', 'A website that sells it']);
    st(S.h, { top: 34, opacity: 1 }); S.boxes.forEach((b, i) => { st(b, { top: KID + i * STEP, opacity: 1 }); b.sq.className = 'mo-sq done'; });
    st(S.reach, { opacity: 1 }); S.tag2.textContent = 'Compound outcome';
    S.lb.textContent = 'Compound outcome'; S.ls.textContent = 'an outcome made of outcomes'; S.lab.style.opacity = 1;
  }
  if (reduced) return still();
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(root);
})();
