// Backlog: an old Someday list. Lines wake, lift off and become cards in a work graph (same element), grow done-when lines,
// ask one question, turn the answer into a taste pill, answer later questions by themselves, and finish. Plain DOM + SVG + CSS.
(function () {
  const host = document.querySelector('.backlog'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const speed = Number(new URLSearchParams(location.search).get('slow')) || 1;
  const NS = 'http://www.w3.org/2000/svg';
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms * speed));
  const later = (fn, ms, t) => setTimeout(() => { if (t === token) fn(); }, ms * speed);
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); if (c) e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const px = (e, o) => { for (const k in o) e.style[k] = typeof o[k] === 'number' && k !== 'opacity' ? o[k] + 'px' : o[k]; return e; };
  const flush = e => e.offsetWidth;
  let seed = 11; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

  const CW = 270, BASE = 60, TALL = 146, COLX = [0, 322, 644, 970];
  const ITEMS = [
    { old: 'A museum of things that failed', date: 'Mar 2016', t: 'The museum of failure', x: COLX[0], y: 280, from: [], l: ['100 failures are on show', 'Anyone can send theirs in'] },
    { old: 'A podcast where people only talk about what flopped', date: 'Nov 2016', t: 'The flop podcast', x: COLX[1], y: 40, from: [0], l: ['Six episodes are out', 'Every guest brings one failure'] },
    { old: 'A book of 100 <s>perfect</s> beautiful failures', date: 'Jun 2017', t: '100 beautiful failures', x: COLX[1], y: 520, from: [0], l: ['The 100 are chosen', 'The first copies are ordered'] },
    { old: 'A travelling show of dead products', date: 'Feb 2018', t: 'The travelling show', x: COLX[2], y: 40, from: [1, 2], l: ['It fits in one van', 'Three cities are booked'] },
    { old: 'A prize for the best failure of the year', date: 'Sep 2019', t: 'The failure prize', x: COLX[2], y: 520, from: [1, 2], l: ['Judges are named', 'Entries are open'] },
    { old: 'A class on how to fail well', date: 'Apr 2020', t: 'How to fail well', x: COLX[3], y: 280, from: [3, 4], l: ['Six lessons are written', 'The first class is full'] },
    { old: 'A hotel just for naps', date: 'Jan 2021', gx: 0, gy: 6 },
    { old: 'A phone that does <s>nothing</s> less every year', date: 'May 2021', gx: 0, gy: 74 },
    { old: 'A bank that talks you out of it', date: 'Aug 2022', gx: 990, gy: 560 },
    { old: 'Letters that arrive in a year', date: 'Dec 2022', gx: 990, gy: 628 },
  ];
  const GW = 250, GH = 58;
  const CAPS = ['Everyone has this list.', 'Old ideas. Still good. Never started.', 'Outcome Factory puts them in order: what has to come first.', 'It works out what done means for each one.', 'It asks you only what you alone can decide.', 'It learns your taste, so next time it does not have to ask.', 'The list you never got to. Done, the way you would do it.'];
  const SHEET = { x: 380, y: 10, w: 480, h: 680 }, LX = 412, LW = 416, LH = 50, LY0 = 96, LSTEP = 56;
  const TILT0 = -1.5;
  let S, stage, cap;

  function setCap(txt) {
    const spans = cap.children, cur = cap.querySelector('.on');
    if (cur && cur.textContent === txt) return;
    const nxt = cur === spans[0] ? spans[1] : spans[0];
    nxt.textContent = txt; if (cur) cur.classList.remove('on'); nxt.classList.add('on');
  }
  function fit() {
    if (!S) return;
    const s = Math.min(1.12, stage.parentNode.clientWidth / 1240);
    S.s = s; stage.style.height = 700 * s + 'px'; S.world.style.transform = `scale(${s})`;
  }
  const poster = (k, label) => {
    const p = document.createElement('div'); p.className = 'bk-po ' + k;
    if (k === 'fun') p.innerHTML = '<span>Oops. Again.</span>'; else if (k === 'sch') p.innerHTML = 'On Failure<b>VOL. II</b>'; else p.textContent = 'FAIL.';
    return p;
  };
  const TONES = [['fun', 'Funny, never cruel', true], ['sch', 'Serious and scholarly'], ['bold', 'Loud and bold']];
  function mkQ(world, title, ghost) {
    const q = mk('bk-q' + (ghost ? ' ghost' : ''), world), inn = mk('bk-qin', q); q.inn = inn;
    mk('bk-qt', inn, title);
    q.opts = TONES.map(([k, nm, sug], i) => {
      const o = mk('bk-opt', inn); px(o, { left: ghost ? 18 + i * 116 : 18 + i * 140 });
      o.appendChild(poster(k)); mk('nm', o, nm); if (sug) mk('sg', o, 'Suggested'); mk('cb', o); return o;
    });
    return q;
  }
  // the sheet is tilted: place each remaining line where it sits on the tilted page
  function layoutLines(theta) {
    const C = [SHEET.x + SHEET.w / 2, SHEET.y + SHEET.h / 2], r = theta * Math.PI / 180, co = Math.cos(r), si = Math.sin(r);
    S.cards.forEach((n, i) => {
      if (n.left) return;
      const cx = LX + LW / 2, cy = LY0 + i * LSTEP + LH / 2, dx = cx - C[0], dy = cy - C[1];
      px(n, { left: C[0] + dx * co - dy * si - LW / 2, top: C[1] + dx * si + dy * co - LH / 2, width: LW, height: LH, transform: `rotate(${theta}deg)` });
    });
    S.sheet.style.transform = `rotate(${theta}deg)`;
  }

  function build() {
    host.innerHTML = '';
    stage = mk('bk-stage', host); cap = mk('bk-cap', host); mk('', cap, '', 'span'); mk('', cap, '', 'span');
    stage.setAttribute('role', 'img'); stage.setAttribute('aria-label', 'An animation: an old Someday list is lifted off the page into an ordered work graph, broken into done-when lines, asks one question, learns your taste, and gets done.');
    stage.classList.toggle('bk-still', reduced || location.search.includes('notrans'));
    const world = mk('bk-world', stage);
    S = { world, pills: [], theta: TILT0 };
    S.glow = mk('bk-glow', world);
    const sheet = S.sheet = mk('bk-sheet', world);
    mk('bk-sh', sheet, 'Someday'); mk('bk-rule', sheet); mk('bk-ring', sheet); mk('bk-curl', sheet);
    const web = document.createElementNS(NS, 'svg'); web.setAttribute('class', 'bk-web'); web.setAttribute('viewBox', '0 0 150 140');
    web.innerHTML = '<g stroke="rgba(214,204,180,.28)" fill="none" stroke-width="1"><path d="M149 0 L8 8"/><path d="M149 0 L44 82"/><path d="M149 0 L128 130"/><path d="M132 1 Q124 24 118 36 Q108 46 88 52"/><path d="M110 2 Q100 28 86 44 Q70 58 40 66"/><path d="M86 3 Q76 22 58 34"/><path d="M146 24 Q138 40 126 44"/></g>';
    sheet.appendChild(web);
    S.dust = mk('bk-dust', world);
    for (let i = 0; i < 44; i++) {
      const d = mk('', S.dust), z = 1 + rnd() * 2.4;
      px(d, { left: rnd() * 640, top: rnd() * 740, width: z, height: z, opacity: .15 + rnd() * .55, animationDuration: (16 + rnd() * 18) + 's', animationDelay: -rnd() * 18 + 's' });
      d.style.setProperty('--dx', (rnd() * 40 - 20) + 'px'); d.style.setProperty('--dy', (rnd() * 30 - 8) + 'px');
    }
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'bk-wires'); svg.setAttribute('viewBox', '0 0 1240 700'); world.appendChild(svg);
    S.wires = [];
    ITEMS.forEach((g, i) => (g.from || []).forEach(f => {
      const a = ITEMS[f], x1 = a.x + CW, y1 = a.y + 30, x2 = g.x, y2 = g.y + 30, c = Math.max(50, Math.abs(x2 - x1) / 2);
      const p = document.createElementNS(NS, 'path'); p.setAttribute('d', `M${x1} ${y1} C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`); svg.appendChild(p);
      const L = p.getTotalLength(); p.style.strokeDasharray = L; p.style.strokeDashoffset = L; S.wires.push({ f, t: i, p });
    }));
    S.kh = mk('bk-kh', world, 'What it knows about you');
    S.q = mkQ(world, 'What tone for the museum?', false); S.g2 = mkQ(world, 'What tone for the podcast?', true); S.g3 = mkQ(world, 'Which cover?', true);
    px(S.q, { width: 440, height: 224 }); [S.g2, S.g3].forEach(q => px(q, { width: 370, height: 124 }));
    S.cards = ITEMS.map((it, i) => {
      const c = mk('bk-c', world);
      c.o = mk('o', c); c.o.innerHTML = it.old; c.d = mk('d', c, it.date); c.t = mk('t', c, it.t || it.old.replace(/<s>.*?<\/s>\s*/g, '').replace(/<[^>]+>/g, '')); c.sq = mk('sq', c);
      if (it.l) { c.tg = mk('tg', c, 'DONE WHEN'); mk('l l1', c, it.l[0]); mk('l l2', c, it.l[1]); c.k1 = mk('ck k1', c); c.k2 = mk('ck k2', c); c.lk = mk('lk', c, ''); }
      return c;
    });
    S.link = document.createElementNS(NS, 'svg'); S.link.setAttribute('class', 'bk-link'); S.link.setAttribute('viewBox', '0 0 1240 700'); S.link.innerHTML = '<path d="M0 0"/>'; world.appendChild(S.link); S.linkP = S.link.firstChild;
    S.cur = mk('bk-cur', world); S.cur.innerHTML = '<svg viewBox="0 0 22 22" width="26" height="26"><path d="M3 2 L3 17 L7 13 L10 20 L13 19 L10 12 L16 12 Z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    layoutLines(TILT0);
    fit();
  }

  const geo = (c, x, y, w, h) => px(c, { left: x, top: y, width: w, height: h });
  const hw = i => S.wires.filter(w => w.t === i);
  function dustFall(n, t) {
    const x0 = parseFloat(n.style.left), y0 = parseFloat(n.style.top);
    for (let i = 0; i < 9; i++) {
      const d = mk('bk-fall', S.world); px(d, { left: x0 + 10 + rnd() * 380, top: y0 + 10 + rnd() * 24, opacity: .9 });
      flush(d); d.style.transform = `translate(${rnd() * 40 - 20}px,${50 + rnd() * 80}px)`; d.style.opacity = 0; later(() => d.remove(), 1500, t);
    }
  }
  function lift(i, t) {
    const n = S.cards[i], g = ITEMS[i];
    n.classList.add('lit'); dustFall(n, t);
    S.theta += 1.5 / 8; later(() => { layoutLines(S.theta); }, 600, t);
    later(() => { n.left = true; n.classList.add('fly'); geo(n, g.x, g.y, CW, BASE); n.style.transform = 'rotate(0deg)'; n.classList.add('g'); }, 450, t);
    later(() => n.classList.remove('fly'), 1900, t);
    hw(i).forEach(w => later(() => { w.p.style.strokeDashoffset = 0; }, 1500, t));
  }
  const grow = i => { const n = S.cards[i]; n.style.height = TALL + 'px'; n.classList.add('tall'); };
  const tick = (i, k) => S.cards[i]['k' + k].classList.add('on');
  function finish(i, t) {
    const n = S.cards[i]; n.classList.remove('run'); tick(i, 1);
    later(() => tick(i, 2), 350, t);
    later(() => { n.classList.add('done'); S.wires.forEach(w => { if (w.f === i) w.p.classList.add('go'); }); }, 750, t);
  }
  const run = i => S.cards[i].classList.add('run');
  const mkPill = txt => { const p = mk('bk-pill', S.world, txt); S.pills.push(p); return p; };
  const pillSlot = k => ({ left: 970, top: 62 + k * 46 });
  function emerge(p, cx, cy, k, t) { px(p, { left: cx - p.offsetWidth / 2, top: cy - 17 }); p.style.opacity = 1; flush(p); later(() => px(p, pillSlot(k)), 200, t); }
  const shut = (q, i) => { px(q, { left: ITEMS[i].x, top: ITEMS[i].y, width: CW, height: TALL }); q.classList.remove('open'); };
  const open = (q, x, y, w, h) => { px(q, { left: x, top: y, width: w, height: h }); q.classList.add('open'); };
  function link(fromY, toY, on) {
    if (on) S.linkP.setAttribute('d', `M970 ${fromY} H 945 V ${toY} H 694`);
    S.linkP.style.opacity = on ? 1 : 0;
  }
  const ghostTo = (n, k) => { const g = ITEMS[6 + k]; n.left = true; n.classList.add('gh'); geo(n, g.gx, g.gy, GW, GH); n.style.transform = 'rotate(0deg)'; };

  function final() {
    S.sheet.style.opacity = 0; S.dust.style.opacity = 0; S.glow.style.opacity = .5; S.glow.style.transform = 'scale(1.35)';
    S.cards.forEach((n, i) => {
      if (i < 6) { geo(n, ITEMS[i].x, ITEMS[i].y, CW, TALL); n.style.transform = 'rotate(0deg)'; n.classList.add('lit', 'g', 'tall', 'done'); n.k1.classList.add('on'); n.k2.classList.add('on'); }
      else { n.classList.add('lit'); ghostTo(n, i - 6); n.classList.add('hi'); }
    });
    S.wires.forEach(w => { w.p.style.strokeDashoffset = 0; w.p.classList.add('go'); });
    S.cards[1].lk.textContent = 'Like the museum'; S.cards[1].lk.classList.add('on'); S.cards[2].lk.textContent = 'Like the museum'; S.cards[2].lk.classList.add('on');
    S.kh.style.opacity = 1;
    ['Funny, never cruel', 'Plain words', 'No stock photos'].forEach((x, k) => { const p = mkPill(x); px(p, pillSlot(k)); p.style.opacity = 1; });
    setCap(CAPS[6]);
  }

  async function loop(t) {
    for (;;) {
      build(); stage.style.opacity = 0; flush(stage); stage.style.opacity = 1; setCap(CAPS[0]);
      await wait(2300, t); setCap(CAPS[1]); await wait(2200, t);
      // 2. it lifts them out, two at a time at most
      setCap(CAPS[2]); S.dust.style.opacity = 0; S.glow.style.transform = 'scale(1.35)';
      for (let i = 0; i < 6; i++) { lift(i, t); await wait(950, t); }
      await wait(900, t); S.sheet.style.opacity = 0;
      for (let k = 0; k < 4; k++) later(() => ghostTo(S.cards[6 + k], k), k * 250, t);
      await wait(1100, t);
      // 3. what done means
      setCap(CAPS[3]);
      for (let i = 0; i < 6; i++) { grow(i); await wait(560, t); }
      await wait(1000, t);
      // 4. it asks
      setCap(CAPS[4]);
      const c1 = S.cards[0]; run(0); await wait(1000, t);
      c1.classList.remove('run'); c1.classList.add('ask');
      const qx = 292, qy = 240; shut(S.q, 0); flush(S.q); open(S.q, qx, qy, 440, 224);
      await wait(1400, t);
      const o1 = S.q.opts[0], tx = qx + 1 + o1.offsetLeft + 80, ty = qy + 1 + o1.offsetTop + 50;
      px(S.cur, { left: qx + 410, top: qy + 205 }); flush(S.cur); S.cur.style.opacity = 1; flush(S.cur);
      px(S.cur, { left: tx, top: ty }); await wait(1250, t);
      S.cur.classList.add('click'); await wait(160, t); S.cur.classList.remove('click');
      o1.classList.add('sel'); S.q.opts.slice(1).forEach(o => o.classList.add('dim')); await wait(800, t);
      // 5. it learns your taste
      setCap(CAPS[5]); S.cur.style.opacity = 0;
      const p1 = mkPill('Funny, never cruel');
      px(p1, { left: qx + 1 + o1.offsetLeft + 64 - p1.offsetWidth / 2, top: qy + 1 + o1.offsetTop + 90 }); flush(p1); p1.style.opacity = 1; flush(p1);
      S.kh.style.opacity = 1; shut(S.q, 0); c1.classList.remove('ask'); c1.classList.add('run'); tick(0, 1);
      later(() => px(p1, pillSlot(0)), 150, t);
      await wait(1400, t);
      finish(0, t); await wait(1000, t); run(1); run(2);
      shut(S.g2, 1); flush(S.g2); open(S.g2, 322, 196, 370, 124);
      await wait(1400, t);
      p1.classList.add('pulse'); link(79, 258, true);
      await wait(800, t); S.g2.opts[0].classList.add('sel'); S.g2.opts.forEach((o, j) => j && o.classList.add('dim')); await wait(650, t);
      link(0, 0, false); p1.classList.remove('pulse'); shut(S.g2, 1);
      S.cards[1].lk.textContent = 'Like the museum'; S.cards[1].lk.classList.add('on');
      const p2 = mkPill('Plain words'); later(() => emerge(p2, COLX[1] + CW - 90, ITEMS[1].y + 60, 1, t), 400, t);
      await wait(1500, t);
      shut(S.g3, 2); S.g3.classList.add('fast'); flush(S.g3); open(S.g3, 322, 380, 370, 124);
      await wait(750, t); p1.classList.add('pulse'); link(79, 440, true);
      await wait(500, t); S.g3.opts[0].classList.add('sel'); S.g3.opts.forEach((o, j) => j && o.classList.add('dim')); await wait(450, t);
      link(0, 0, false); p1.classList.remove('pulse'); shut(S.g3, 2);
      S.cards[2].lk.textContent = 'Like the museum'; S.cards[2].lk.classList.add('on');
      const p3 = mkPill('No stock photos'); later(() => emerge(p3, COLX[1] + CW - 90, ITEMS[2].y + 60, 2, t), 300, t);
      await wait(1300, t);
      // 6. the list, done
      setCap(CAPS[6]); S.cards.slice(6).forEach(n => n.classList.add('hi'));
      finish(1, t); finish(2, t); await wait(1100, t);
      run(3); run(4); await wait(1200, t);
      finish(3, t); finish(4, t); await wait(1100, t);
      run(5); await wait(1200, t);
      finish(5, t); await wait(3800, t);
      stage.style.opacity = 0; await wait(1000, t);
    }
  }
  addEventListener('resize', fit);
  if (reduced) { build(); final(); return; }
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
