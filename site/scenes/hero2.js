// Hero 2: a wall of old, contrarian ideas. Seven notes wake, lift off and become a work graph (same element, FLIP-style),
// grow done-when lines, ask a question, learn taste, and get built. Plain DOM + SVG + CSS transitions. One IIFE.
(function () {
  const host = document.querySelector('.hero2'); if (!host) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const speed = Number(new URLSearchParams(location.search).get('slow')) || 1;
  const NS = 'http://www.w3.org/2000/svg';
  let token = 0;
  const wait = (ms, t) => new Promise((res, rej) => setTimeout(() => (t === token ? res() : rej(new Error('stop'))), ms * speed));
  const later = (fn, ms, t) => setTimeout(() => { if (t === token) fn(); }, ms * speed);
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); if (c) e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const px = (e, o) => { for (const k in o) e.style[k] = typeof o[k] === 'number' && k !== 'opacity' ? o[k] + 'px' : o[k]; return e; };
  const flush = e => e.offsetWidth;
  let seed = 7; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

  const CW = 290, BASE = 60, TALL = 146, WX = [40, 385, 760, 1110];
  const G = [ // the seven: wall title, card title, graph place, needs, done-when lines
    { old: 'A restaurant with one dish', t: 'One-dish restaurant', x: WX[0], y: 375, from: [], l: ['Tables can be booked online', 'The first 50 dinners are sold'], date: 'Mar 2017' },
    { old: 'A cookbook with one recipe', t: 'One-recipe cookbook', x: WX[1], y: 100, from: [0], l: ['The recipe fits on one page', '100 copies are ordered'], date: 'Aug 2018' },
    { old: 'A dinner club with one long table', t: 'One-table dinner club', x: WX[1], y: 650, from: [0], l: ['One table, twelve seats, monthly', 'The first night is full'], date: 'Jan 2019' },
    { old: 'A grocery box for exactly that dish', t: 'The one-dish box', x: WX[2], y: 100, from: [1], l: ['Everything for the dish, in one box', 'The first 20 boxes ship'], date: 'Jun 2020' },
    { old: 'A cooking class that teaches one meal', t: 'One-meal class', x: WX[2], y: 300, from: [1], l: ['One evening, one meal', 'Ten people have cooked it'], date: 'Oct 2021' },
    { old: 'A food guide with one pick per city', t: 'One-pick food guide', x: WX[2], y: 650, from: [2], l: ['One place per city, ten cities', 'Readers can send their pick'], date: 'Feb 2022' },
    { old: 'A festival with one stall', t: 'One-stall festival', x: WX[3], y: 375, from: [3, 4, 5], l: ['One stall, one dish, one day', '500 tickets are sold'], date: 'Sep 2023' },
  ];
  const OTHERS = ['A hotel just for naps', 'A phone that does less every year', 'A newspaper with only good news that is true', 'A gym for people who hate gyms', 'A school with no grades', 'A bank that talks you out of it', 'A map of the quietest streets', 'A museum of things that failed', 'A shop open one day a year', 'A radio station with no talking', 'Rent a grandma', 'A calendar with three-day weekends', 'Letters that arrive in a year', 'A dating app with no photos', 'A bar with no phones', 'A bookshop that sells one book a month', 'An airline with only window seats', 'A cinema that shows one film a week', 'A clock with no minutes', 'A park you have to whisper in', 'Shoes you can repair forever', 'A town square for the internet', 'A lullaby hotline', 'A menu with no prices', 'A train that goes nowhere, slowly', 'A wedding with ten guests'];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const CAPS = ['Everyone has a wall like this.', 'Years of ideas nobody else believed in.', 'Outcome Factory takes them off the wall and puts them in order.', 'It works out what done means for each one.',
    'It asks you only what you alone can decide.', 'It learns your taste, so next time it does not have to ask.', 'The wall you never got to. Built, the way you would build it.'];
  const SPECIAL_KIND = [['sticky', '#e6d77c'], ['card'], ['sticky', '#e3a9a6'], ['sticky', '#9fc3d6'], ['card'], ['sticky', '#e6d77c'], ['sticky', '#9fc3d6']];
  const SPECIAL_CELL = [8, 18, 10, 23, 16, 25, 12];
  const OTHER_KINDS = ['sticky:#e3a9a6', 'page', 'phone', 'sticky:#9fc3d6', 'card', 'sticky:#e6d77c', 'nap', 'page', 'sticky:#e3a9a6', 'card', 'sticky:#9fc3d6', 'phone', 'sticky:#e6d77c', 'page', 'card', 'sticky:#e3a9a6', 'sticky:#9fc3d6', 'page', 'sticky:#e6d77c', 'card', 'sticky:#e3a9a6', 'page', 'sticky:#9fc3d6', 'card', 'sticky:#e6d77c', 'sticky:#e3a9a6'];
  const SIZES = { sticky: [244, 192], card: [290, 172], page: [268, 214], phone: [240, 144], nap: [256, 196] };
  let S, capIdx = 0;

  function setCap(txt) {
    const spans = S.cap.children, cur = S.cap.querySelector('.on');
    if (cur && cur.textContent === txt) return;
    const nxt = cur === spans[0] ? spans[1] : spans[0];
    nxt.textContent = txt; if (cur) cur.classList.remove('on'); nxt.classList.add('on');
  }
  function fit() {
    if (!S) return;
    const w = host.clientWidth, h = host.clientHeight, s = Math.max(w / 1440, h / 900);
    S.s = s; S.world.style.transform = `translate(${(w - 1440 * s) / 2}px,${(h - 900 * s) / 2}px) scale(${s})`;
    placeHead();
  }
  function placeHead() {
    const hd = S.hd, w = host.clientWidth, h = host.clientHeight; hd.style.transition = 'none';
    S.hdW = hd.offsetWidth; S.hdH = hd.offsetHeight; hd.style.transition = '';
    const sc = 22 / parseFloat(getComputedStyle(S.h1).fontSize);
    S.hdBig = `translate(${(w - S.hdW) / 2}px,${(h - S.hdH) / 2 - 10}px) scale(1)`;
    S.hdSmall = `translate(36px,28px) scale(${sc})`;
    S.hd.style.transform = S.hd.classList.contains('small') ? S.hdSmall : S.hdBig;
  }

  function plate(kind, small) {
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', '0 0 80 80');
    const base = '<circle cx="40" cy="40" r="39" fill="#e9e5db"/><circle cx="40" cy="40" r="31" fill="#f6f3ec" stroke="#d6d1c4" stroke-width="1.2"/>';
    const food = {
      pasta: '<g fill="none" stroke="#e5c35a" stroke-width="3" stroke-linecap="round"><path d="M22 40c4-12 30-14 36-2"/><path d="M24 46c6-10 26-10 32 0"/><path d="M28 34c8-6 18-4 24 2"/><path d="M26 52c10-6 22-6 28 0"/></g><circle cx="46" cy="30" r="8" fill="#f4e04e" stroke="#d9c230" stroke-width="1.5"/><path d="M46 22v16M38 30h16" stroke="#e8d23c" stroke-width="1"/><g fill="#4e8a46"><ellipse cx="30" cy="30" rx="4" ry="2.2" transform="rotate(-30 30 30)"/><ellipse cx="54" cy="52" rx="4" ry="2.2" transform="rotate(20 54 52)"/></g>',
      chicken: '<ellipse cx="38" cy="38" rx="17" ry="13" fill="#a8622b" transform="rotate(-20 38 38)"/><ellipse cx="34" cy="33" rx="9" ry="5" fill="#c68544" transform="rotate(-20 34 33)"/><circle cx="55" cy="50" r="6" fill="#dcb65f"/><circle cx="26" cy="54" r="5.5" fill="#d3ab55"/><circle cx="52" cy="28" r="5" fill="#dcb65f"/><path d="M52 58c6 0 9-4 11-8M58 56c1-4 5-6 8-6" stroke="#4e8a46" stroke-width="2" fill="none" stroke-linecap="round"/>',
      soup: '<circle cx="40" cy="40" r="23" fill="#c4402e"/><circle cx="40" cy="40" r="23" fill="none" stroke="#a63323" stroke-width="2"/><path d="M26 42c6-8 12 6 18-2s8-6 12-2" stroke="#f5e6d2" stroke-width="3.5" fill="none" stroke-linecap="round"/><ellipse cx="48" cy="30" rx="5" ry="2.8" fill="#4e8a46" transform="rotate(-35 48 30)"/><circle cx="32" cy="52" r="1.8" fill="#2c1a14"/><circle cx="38" cy="55" r="1.4" fill="#2c1a14"/>',
    }[kind];
    svg.innerHTML = base + food; return svg;
  }
  const DISH = [['pasta', 'Lemon pasta', 'Six ingredients', true], ['chicken', 'Roast chicken', 'Sunday in one pan'], ['soup', 'Tomato soup', 'Cheap, warm, hard to get wrong']];
  function mkQ(world, title, ghost) {
    const q = mk('h2-q' + (ghost ? ' ghost' : ''), world), inn = mk('h2-qin', q); q.inn = inn;
    mk('h2-qt', inn, title);
    q.opts = DISH.map(([k, nm, rs, sug], i) => {
      const o = mk('opt2', inn); px(o, { left: ghost ? 18 + i * 108 : 18 + i * 124 });
      mk('pl', o).appendChild(plate(k)); mk('nm', o, nm); mk('rs', o, rs); if (sug) mk('sg', o, 'Suggested'); mk('cb', o); return o;
    });
    return q;
  }

  function build() {
    host.innerHTML = '';
    host.classList.toggle('h2-still', reduced || location.search.includes('notrans'));
    const cam = mk('h2-cam', host), world = mk('h2-world', cam);
    S = { cam, world, notes: [], pills: [], capI: 0 };
    // atmosphere (above the wall)
    S.grain = mk('h2-grain', host); S.vig = mk('h2-vig', host);
    S.haze = mk('h2-haze', host);
    for (let i = 0; i < 72; i++) {
      const d = mk('', S.haze), z = 1 + rnd() * 2.2;
      px(d, { left: rnd() * 100 + '%', top: rnd() * 100 + '%', width: z, height: z, opacity: .12 + rnd() * .5, animationDuration: (18 + rnd() * 18) + 's', animationDelay: -rnd() * 18 + 's' });
      d.style.setProperty('--dx', (rnd() * 60 - 30) + 'px'); d.style.setProperty('--dy', (rnd() * 40 - 12) + 'px');
    }
    S.webs = [['right:0;top:0', 'M220 0 L10 14 M220 0 L70 120 M220 0 L190 210 M196 2 Q180 40 168 58 Q150 74 120 82 M160 4 Q140 46 118 70 Q96 90 50 100 M120 6 Q104 36 80 52', ''],
      ['left:0;bottom:0;transform:scaleY(-1) scaleX(-1)', 'M220 0 L10 14 M220 0 L70 120 M220 0 L190 210 M196 2 Q180 40 168 58 Q150 74 120 82 M160 4 Q140 46 118 70 Q96 90 50 100', '']].map(([pos, d]) => {
      const s = document.createElementNS(NS, 'svg'); s.setAttribute('class', 'h2-web'); s.setAttribute('viewBox', '0 0 220 220'); s.setAttribute('style', pos);
      s.innerHTML = `<path d="${d}" stroke="rgba(214,204,180,.3)" fill="none" stroke-width="1"/>`; host.appendChild(s); return s;
    });
    // the wall
    const cells = []; for (let r = 0; r < 5; r++) for (let c = 0; c < 7; c++) cells.push([c, r]);
    const used = cells.map((_, i) => i).filter(i => i !== 0 && i !== 34);
    const others = used.filter(i => !SPECIAL_CELL.includes(i));
    const specs = [];
    G.forEach((g, i) => { const [k, col] = SPECIAL_KIND[i]; specs.push({ cell: SPECIAL_CELL[i], kind: k, col, text: g.old, date: g.date, sp: i }); });
    others.forEach((cell, j) => {
      const [k, col] = OTHER_KINDS[j].split(':');
      specs.push({ cell, kind: k, col, text: OTHERS[j], date: MON[Math.floor(rnd() * 12)] + ' ' + (2016 + Math.floor(rnd() * 9)), sp: -1 });
    });
    specs.sort((a, b) => a.cell - b.cell);
    specs.forEach((sp, z) => {
      const [c, r] = cells[sp.cell], [w, h] = SIZES[sp.kind];
      const cx = -60 + (c + .5) * (1560 / 7) + (rnd() - .5) * 60, cy = -50 + (r + .5) * 200 + (rnd() - .5) * 50;
      const rot = (rnd() - .5) * 10;
      const n = mk('h2n k-' + sp.kind, world); if (sp.col) n.style.setProperty('--bg', sp.col);
      n.o = mk('o', n, sp.text); n.d = mk('d', n, sp.date);
      if (sp.kind === 'phone') mk('ph', n);
      if (sp.kind === 'nap') { const s = document.createElementNS(NS, 'svg'); s.setAttribute('class', 'doodle'); s.setAttribute('viewBox', '0 0 70 50'); s.innerHTML = '<g fill="none" stroke="#6a665c" stroke-width="1.6" stroke-linecap="round"><circle cx="18" cy="26" r="11"/><path d="M34 12l8 22 8-22 8 22"/><path d="M6 46c14-6 40-6 58 0"/></g>'; n.appendChild(s); }
      if (rnd() < .22 && sp.kind !== 'phone') mk('tape', n); else if (rnd() < .22 && sp.kind !== 'phone' && sp.kind !== 'page') mk('pin', n);
      if (rnd() < .2 && sp.kind !== 'phone') mk('curl', n);
      mk('dm', n);
      n.t = mk('t', n, sp.sp >= 0 ? G[sp.sp].t : ''); n.sq = mk('sq', n); n.tg = mk('tg', n, 'DONE WHEN');
      if (sp.sp >= 0) { const g = G[sp.sp]; n.l1 = mk('l l1', n, g.l[0]); n.l2 = mk('l l2', n, g.l[1]); n.k1 = mk('ck k1', n); n.k2 = mk('ck k2', n); n.lk = mk('lk', n, ''); }
      n.rot = rot; n.sp = sp.sp; n.kind = sp.kind; n.cx = cx; n.cy = cy; n.w = w; n.h = h;
      px(n, { left: cx - w / 2, top: cy - h / 2 + 50, width: w, height: h, zIndex: 2 + z % 15, transform: `rotate(${rot}deg)` });
      S.notes.push(n);
    });
    S.cards = G.map((g, i) => S.notes.find(n => n.sp === i));
    S.others = S.notes.filter(n => n.sp < 0);
    // ghost candidates: rect notes nearest the edges
    S.ghosts = S.others.filter(n => n.kind === 'sticky' || n.kind === 'card').sort((a, b) => (Math.abs(b.cx - 720) / 720 + Math.abs(b.cy - 450) / 450) - (Math.abs(a.cx - 720) / 720 + Math.abs(a.cy - 450) / 450)).slice(0, 8);
    // wires
    const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'h2-wires'); svg.setAttribute('viewBox', '0 0 1440 900'); world.appendChild(svg);
    S.wires = []; // {from,to,p}
    G.forEach((g, i) => g.from.forEach(f => {
      const a = G[f], x1 = a.x + CW, y1 = a.y + 30, x2 = g.x, y2 = g.y + 30, c = Math.max(40, Math.abs(x2 - x1) / 2);
      const p = document.createElementNS(NS, 'path'); p.setAttribute('d', `M${x1} ${y1} C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`); svg.appendChild(p);
      const L = p.getTotalLength(); p.style.strokeDasharray = L; p.style.strokeDashoffset = L; S.wires.push({ f, t: i, p });
    }));
    S.kh = mk('h2-kh', world, 'What it knows about you');
    S.q = mkQ(world, 'Which dish?', false); S.g2 = mkQ(world, 'Which recipe for the book?', true); S.g3 = mkQ(world, 'Which dish for the club?', true);
    px(S.q, { width: 400, height: 300 }); [S.g2, S.g3].forEach(q => px(q, { width: 360, height: 160 }));
    S.link = document.createElementNS(NS, 'svg'); S.link.setAttribute('class', 'h2-link'); S.link.setAttribute('viewBox', '0 0 1440 900'); S.link.innerHTML = '<path d="M0 0"/>'; world.appendChild(S.link); S.linkP = S.link.firstChild;
    S.cur = mk('h2-cur', world); S.cur.innerHTML = '<svg viewBox="0 0 22 22" width="26" height="26"><path d="M3 2 L3 17 L7 13 L10 20 L13 19 L10 12 L16 12 Z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    // headline and caption live on the screen, not in the world
    S.hd = mk('h2-hd', host); S.h1 = mk('h2-h', S.hd, 'Your taste, at full scale.', 'h1'); mk('h2-s', S.hd, 'More ideas than hours. Now every one gets made, the way you would make it.', 'p');
    S.cap = mk('h2-cap', host); mk('', S.cap, '', 'span'); mk('', S.cap, '', 'span');
    fit();
  }

  const geo = (c, x, y, w, h) => px(c, { left: x, top: y, width: w, height: h });
  const hw = i => S.wires.filter(w => w.t === i);
  const dustFall = (n, t) => {
    const x0 = parseFloat(n.style.left), y0 = parseFloat(n.style.top);
    for (let i = 0; i < 9; i++) {
      const d = mk('h2-fall', S.world); px(d, { left: x0 + 8 + rnd() * (n.w - 16), top: y0 + 10 + rnd() * 30, opacity: .85 });
      flush(d); d.style.transform = `translate(${rnd() * 40 - 20}px,${50 + rnd() * 80}px)`; d.style.opacity = 0; later(() => d.remove(), 1500, t);
    }
  };
  function lift(i, t) {
    const n = S.cards[i], g = G[i];
    n.classList.add('aw'); n.style.zIndex = 40 + i; n.style.transform = 'rotate(0deg)'; dustFall(n, t);
    later(() => { n.classList.add('fly'); geo(n, g.x, g.y, CW, BASE); n.classList.add('g'); }, 700, t);
    later(() => n.classList.remove('fly'), 2100, t);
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
  const mkPill = txt => { const p = mk('h2-pill', S.world, txt); S.pills.push(p); return p; };
  const pillSlot = k => ({ left: 1110, top: 112 + k * 46 });
  function emerge(p, cx, cy, k, t) { px(p, { left: cx - p.offsetWidth / 2, top: cy - 17 }); p.style.opacity = 1; flush(p); later(() => px(p, pillSlot(k)), 200, t); }
  const shut = (q, i) => { px(q, { left: G[i].x, top: G[i].y, width: CW, height: TALL }); q.classList.remove('open'); };
  const open = (q, x, y) => { px(q, { left: x, top: y }); q.classList.add('open'); };
  const sizeQ = (q, w, h) => px(q, { width: w, height: h });
  function link(y, on) {
    if (on) { S.linkP.setAttribute('d', `M${1110} ${135 + (S.linkFrom || 0)} H 1085 V ${y} H 748`); }
    S.linkP.style.opacity = on ? 1 : 0;
  }
  function ghostAnswer(q, i, y, tagTxt, pillTxt, k, fast, t) { /* returns a promise chain via caller */ }

  function final() {
    S.cam.style.transform = 'none';
    S.haze.style.opacity = 0; S.grain.style.opacity = 0; S.webs.forEach(w => w.style.opacity = 0); S.vig.style.opacity = .3;
    S.hd.classList.add('small'); S.hd.style.transform = S.hdSmall; S.hd.style.opacity = .8;
    S.others.forEach(n => { n.classList.add('show', 'bg'); });
    S.cards.forEach((n, i) => { n.classList.add('show', 'aw', 'g', 'tall', 'done'); n.style.transform = 'rotate(0deg)'; geo(n, G[i].x, G[i].y, CW, TALL); n.k1.classList.add('on'); n.k2.classList.add('on'); });
    S.wires.forEach(w => { w.p.style.strokeDashoffset = 0; w.p.classList.add('go'); });
    S.cards[1].lk.textContent = 'Like the restaurant'; S.cards[1].lk.classList.add('on'); S.cards[2].lk.textContent = 'You like long tables'; S.cards[2].lk.classList.add('on');
    S.kh.style.opacity = 1;
    ['Simple, done properly', 'One thing, not ten', 'Long tables'].forEach((x, k) => { const p = mkPill(x); px(p, pillSlot(k)); p.style.opacity = 1; });
    S.ghosts.slice(0, 5).forEach(n => { n.classList.add('gh'); });
    setCap(CAPS[6]);
  }

  async function loop(t) {
    for (;;) {
      build(); S.hd.style.opacity = 0; flush(S.hd); S.hd.style.opacity = 1;
      // 0. the headline, alone
      await wait(2700, t);
      S.hd.classList.add('small'); S.hd.style.transform = S.hdSmall;
      // 1. the wall rises
      await wait(500, t);
      S.notes.forEach((n, i) => { n.style.transitionDelay = ''; });
      S.notes.forEach(n => { n.style.top = (parseFloat(n.style.top) - 50) + 'px'; n.classList.add('show'); });
      S.cam.classList.add("drift"); S.webs.forEach(w => w.style.opacity = 1); S.cam.style.transform = `translate(${-34 * S.s}px,${-16 * S.s}px)`;
      setCap(CAPS[0]); await wait(2600, t); setCap(CAPS[1]); await wait(2000, t);
      // 2. it lifts them out
      setCap(CAPS[2]); S.cam.classList.remove('drift'); S.cam.style.transform = 'translate(0,0)';
      S.haze.style.opacity = 0; S.grain.style.opacity = .05; S.vig.style.opacity = .35; S.webs.forEach(w => w.style.opacity = 0);
      later(() => S.others.forEach(n => n.classList.add('bg')), 900, t);
      for (let i = 0; i < 7; i++) { lift(i, t); await wait(850, t); }
      await wait(1000, t);
      later(() => S.ghosts.slice(0, 3).forEach((n, j) => later(() => wakeGhost(n), j * 700, t)), 0, t);
      // 3. what done means
      setCap(CAPS[3]);
      for (let i = 0; i < 7; i++) { grow(i); await wait(680, t); }
      await wait(1200, t);
      // 4. it asks
      setCap(CAPS[4]);
      const c1 = S.cards[0]; run(0); await wait(1300, t);
      c1.classList.remove('run'); c1.classList.add('ask');
      shut(S.q, 0); flush(S.q); const qx = 342, qy = 300; open(S.q, qx, qy); sizeQ(S.q, 400, 300);
      await wait(1500, t);
      const o2 = S.q.opts[1], tx = qx + 1 + o2.offsetLeft + 60, ty = qy + 1 + o2.offsetTop + 44;
      px(S.cur, { left: qx + 380, top: qy + 290 }); flush(S.cur); S.cur.style.opacity = 1; flush(S.cur);
      px(S.cur, { left: tx, top: ty }); await wait(1300, t);
      S.cur.classList.add('click'); await wait(160, t); S.cur.classList.remove('click');
      o2.classList.add('sel'); S.q.opts.forEach(o => o !== o2 && o.classList.add('dim')); await wait(900, t);
      // 5. it learns your taste
      setCap(CAPS[5]); S.cur.style.opacity = 0;
      const p1 = mkPill('Simple, done properly');
      px(p1, { left: qx + 1 + o2.offsetLeft + 59 - p1.offsetWidth / 2, top: qy + 1 + o2.offsetTop + 124 }); flush(p1); p1.style.opacity = 1; flush(p1);
      S.kh.style.opacity = 1; shut(S.q, 0); c1.classList.remove('ask'); c1.classList.add('run'); tick(0, 1);
      later(() => px(p1, pillSlot(0)), 150, t);
      await wait(1500, t);
      finish(0, t); await wait(1000, t); run(1); run(2);
      // ghost 1: the cookbook answers itself
      const gx = 385; shut(S.g2, 1); flush(S.g2); open(S.g2, gx, 258); sizeQ(S.g2, 360, 160);
      await wait(1500, t);
      p1.classList.add('pulse'); S.linkFrom = 0; link(273, true);
      await wait(900, t); S.g2.opts[1].classList.add('sel'); S.g2.opts.forEach((o, j) => j !== 1 && o.classList.add('dim')); await wait(700, t);
      link(0, false); p1.classList.remove('pulse'); shut(S.g2, 1); sizeQ(S.g2, CW, TALL);
      S.cards[1].lk.textContent = 'Like the restaurant'; S.cards[1].lk.classList.add('on');
      const p2 = mkPill('One thing, not ten'); later(() => emerge(p2, WX[1] + CW - 90, G[1].y + 60, 1, t), 400, t);
      await wait(1700, t);
      // ghost 2: the dinner club, faster
      shut(S.g3, 2); S.g3.classList.add('fast'); flush(S.g3); open(S.g3, gx, 470); sizeQ(S.g3, 360, 160);
      await wait(800, t); p1.classList.add('pulse'); S.linkFrom = 0; link(548, true);
      await wait(550, t); S.g3.opts[1].classList.add('sel'); S.g3.opts.forEach((o, j) => j !== 1 && o.classList.add('dim')); await wait(450, t);
      link(0, false); p1.classList.remove('pulse'); shut(S.g3, 2); sizeQ(S.g3, CW, TALL);
      S.cards[2].lk.textContent = 'You like long tables'; S.cards[2].lk.classList.add('on');
      const p3 = mkPill('Long tables'); later(() => emerge(p3, WX[1] + CW - 90, G[2].y + 60, 2, t), 300, t);
      await wait(1500, t);
      // 6. it all gets built
      setCap(CAPS[6]);
      S.ghosts.forEach(n => { n.classList.add('hi'); });
      finish(1, t); finish(2, t); await wait(1100, t);
      run(3); run(4); run(5); await wait(1300, t);
      finish(3, t); finish(4, t); finish(5, t); await wait(1100, t);
      run(6); await wait(1300, t);
      finish(6, t); await wait(4200, t);
      S.hd.style.opacity = 0; host.style.transition = 'opacity .9s'; host.style.opacity = 0; await wait(1000, t);
      host.style.opacity = 1; host.style.transition = '';
    }
  }
  function wakeGhost(n) {
    const dx = n.cx < 720 ? -36 : 36, dy = n.cy < 450 ? -24 : 24;
    n.style.left = (parseFloat(n.style.left) + dx) + 'px'; n.style.top = (parseFloat(n.style.top) + dy) + 'px'; n.style.transform = 'rotate(0deg) scale(.82)'; n.classList.add('gh');
  }
  addEventListener('resize', fit);
  if (reduced) { build(); final(); return; }
  new IntersectionObserver(es => {
    const on = es.some(e => e.isIntersecting); token++;
    if (on) { const t = token; loop(t).catch(() => {}); }
  }, { threshold: .25 }).observe(host);
})();
