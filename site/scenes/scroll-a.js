// Chapter A of the scroll story: the Someday list -> ten ideas -> ten chats (the old way) -> one work graph (the new way)
// -> done-when -> a question and a taste -> add an idea -> hand off to one card. render(p) is a pure function of p.
(() => {
  if (!window.SX) return;
  const ASSET = (f) => new URL('../assets/' + f, document.currentScript ? document.currentScript.src : location.href).href;
  const IMG_GAME = ASSET('game-s.jpg'), IMG_SKETCH = ASSET('sketch-s.jpg');
  const { seg, lerp, ease, clamp } = SX;
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (c, p, txt, tag) => { const e = document.createElement(tag || 'div'); if (c) e.className = c; if (txt != null) e.textContent = txt; p.appendChild(e); return e; };
  const px = (e, o) => { for (const k in o) e.style[k] = typeof o[k] === 'number' && k !== 'opacity' ? o[k] + 'px' : o[k]; return e; };

  const CW = 236, BASE = 60, TALL = 126;
  const IT = [
    { old: 'Finish the game I drew at fourteen', date: '2009', t: 'Build the game', d: [263, 237], l: ['Every level plays', 'Jumps feel right'] },
    { old: 'Redraw it properly, in one look', date: '2011', t: 'The look', d: [4, 237], l: ['You pick one', 'Every drawing redone in it'] },
    { old: 'Let strangers try it', date: '2013', t: 'Playtest', d: [522, 237], l: ['No level stops most testers', 'Every level retested'] },
    { old: 'Put it on the App Store', date: '2015', t: 'On the App Store', d: [781, 110], l: ['Apple approves it', 'Live on the App Store'] },
    { old: 'Make a trailer', date: '2017', t: 'The trailer', d: [781, 374], l: ['Cut to 30 seconds', 'Shows the best levels'] },
    { old: 'Get 100 people to play it', date: '2019', t: 'First 100 players', d: [1040, 237], l: ['100 people play it', 'Reviews average 4 stars'] },
    { old: 'A secret night level', date: '2019', t: 'The night level', d: [522, 400], l: ['Unlocks after level 8', 'Plays in the dark'] },
    { old: 'Android too', date: '2020' }, { old: 'Stickers of the characters', date: '2020' }, { old: 'A level my kid designs', date: '2021' },
  ];
  const WIRES = [[1, 0], [0, 2], [2, 3], [2, 4], [3, 5], [4, 5], [0, 6], [6, 3]];
  const RANK = { 1: 0, 0: 1, 2: 2, 3: 3, 4: 4, 5: 5 };
  const LC = k => [1152, 438 + k * 60]; // centres of the parked Later cards
  const TC = i => [150 + (i % 5) * 245, i < 5 ? 195 : 485];
  const SCJ = i => [((i * 37) % 11 - 5) * 3, ((i * 53) % 9 - 4) * 3];
  const RS = i => ((i * 53) % 9 - 4) * .9, CR = i => ((i * 37) % 7 - 3) * .45;
  const MSG = ['Where do we start?', 'Draft is ready. Thoughts?', 'Which version do you want?', 'Can you check this?', 'Almost. Make it shorter.', 'Ok, trying again.', 'I need a decision here.', 'Waiting on your reply.', 'Added the details.', 'Still stuck on the title.', 'Should I keep going?', 'Pasting the last version.', 'Not sure about this part.', 'Any update?'];
  const NB = 14, BSTEP = 36, BAREA = 168;
  const hexRGB = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const mixHex = (a, b, t) => { const A = hexRGB(a), B = hexRGB(b); return `rgb(${A.map((v, i) => Math.round(lerp(v, B[i], t))).join(',')})`; };
  const mb = (a, b, t) => ({ cx: lerp(a.cx, b.cx, t), cy: lerp(a.cy, b.cy, t), w: lerp(a.w, b.w, t), h: lerp(a.h, b.h, t), rot: lerp(a.rot, b.rot, t) });
  const SHEET = { x: 380, y: 24, w: 520, h: 672 }, LX = 400, LW = 480, LH = 48, LY0 = 108, LSTEP = 56;
  const PS = [[1024, 56], [1024, 100]], KH = [1024, 30];
  const QBOX = [4, 392, 444, 224], GBOX = [657, 512, 360, 122];
  const CUR0 = [382, 607], CUR1 = [12 + 18 + 64, 392 + 58 + 40], PILL0 = [12 + 18 + 64, 392 + 58 + 100];

  let el = {};
  const poster = (k, ghost) => {
    const p = document.createElement('div'); p.className = 'sa-po ' + k;
    const im = (src) => { const i = document.createElement('img'); i.src = src; i.alt = ''; p.appendChild(i); };
    if (k === 'hand') im(IMG_GAME); else if (k === 'flat') im(IMG_GAME); else im(IMG_GAME);
    return p;
  };
  const OPTS = [['hand', 'Hand-drawn, like your sketch', true], ['flat', 'Flat and bright'], ['pix', 'Pixel art']];
  function mkQ(world, title, ghost) {
    const q = mk('sa-q abs' + (ghost ? ' ghost' : ''), world), inn = mk('sa-qin abs', q); q.inn = inn; mk('sa-qt', inn, title);
    q.opts = OPTS.map(([k, nm, sug], i) => {
      const o = mk('sa-opt', inn); o.style.left = (ghost ? 18 + i * 116 : 18 + i * 140) + 'px';
      o.appendChild(poster(k)); mk('nm', o, nm); if (sug) mk('sg', o, 'Suggested'); o.ring = mk('ring', o); o.cb = mk('scb', o); return o;
    });
    return q;
  }

  SX.add({
    id: 'a', len: 9,
    mount(layer) {
      layer.classList.add('abs'); el = { cards: [], pills: [] };
      const mkabs = (c, parent, txt) => { const e = mk(c, parent || layer, txt); e.style.position = 'absolute'; return e; };
      el.glow = { style: {} }; el.dust = { style: {} };
      const sheet = el.sheet = mkabs('sa-sheet'); sheet.classList.add('abs');
      mkabs('sa-sh', sheet, 'Someday'); mkabs('sa-edit', sheet, 'Last edited 4 years ago'); mkabs('sa-rule', sheet);
      const svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'sa-wires'); svg.setAttribute('viewBox', '0 0 1280 720'); layer.appendChild(svg);
      el.wires = WIRES.map(([f, t]) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('pathLength', '1'); p.style.strokeDasharray = '1 1'; svg.appendChild(p); return { f, t, p }; });
      el.kh = mkabs('sa-kh', null, 'What it knows about you'); px(el.kh, { left: KH[0], top: KH[1] });
      el.later = mkabs('sa-later', null, 'Later');
      el.count = mkabs('sa-count');
      el.q = mkQ(layer, 'Which of these is your game?', false); el.g = mkQ(layer, 'What style for the trailer?', true);
      px(el.q, { left: 0, top: 0 }); px(el.g, { left: 0, top: 0 });
      IT.forEach((it, i) => {
        const c = mkabs('sa-c'); c.i = i;
        c.fr = mk('sfr', c); c.ovd = mk('ovd', c); c.bar = mk('bar', c); c.rg = mk('rg', c); c.ra = mk('ra', c);
        c.rc = mk('rc', c); c.o = mk('o', c); c.o.innerHTML = it.old; c.d = mk('d', c, it.date); c.t0 = mk('t0', c, it.old); c.t = mk('t', c, it.t || it.old);
        c.bub = mk('bub', c); c.col = mk('col', c.bub); c.bs = [];
        for (let k = 0; k < NB; k++) { const b = mk(k % 3 === 1 ? 'me' : '', c.col, MSG[(k + i * 3) % MSG.length], 'b'); b.style.top = (k * BSTEP) + 'px'; if (k % 3 === 1) b.style.right = '0'; else b.style.left = '0'; c.bs.push(b); }
        c.chip = mk('chip', c); c.chip.innerHTML = '<i></i>waiting for you…';
        if (it.l) { c.tg = mk('tg', c, 'DONE WHEN'); c.l1 = mk('l l1', c, it.l[0]); c.l2 = mk('l l2', c, it.l[1]); c.k1 = mk('ck k1', c); c.k2 = mk('ck k2', c); c.lk = mk('lk', c, i === 4 ? 'Like the game' : ''); c.sq = mk('sq', c); c.fsq = mk('fsq', c); }
        el.cards.push(c);
      });
      el.link = document.createElementNS(NS, 'svg'); el.link.setAttribute('class', 'sa-link'); el.link.setAttribute('viewBox', '0 0 1280 720'); el.link.innerHTML = '<path d="M1024 77 H 1028 V 573 H 1017"/>'; layer.appendChild(el.link); el.linkP = el.link.firstChild;
      el.pills = ['Hand-drawn, like the sketch', 'No voice-over'].map(t => { const p = mkabs('sa-pill', null, t); p.pr = mk('pr', p); p.pr.style.position = 'absolute'; return p; });
      el.cur = mkabs('sa-cur'); el.cur.innerHTML = '<svg viewBox="0 0 22 22" width="26" height="26"><path d="M3 2 L3 17 L7 13 L10 20 L13 19 L10 12 L16 12 Z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>';
      el.in = mkabs('sa-in'); el.in.pl = mk('pl', el.in, '+ Add an idea'); el.in.tx = mk('tx', el.in, ''); el.in.txt = document.createTextNode(''); el.in.tx.appendChild(el.in.txt); el.in.cr = mk('cr', el.in.tx); el.in.style.position = 'absolute';
    },
    caption(p) {
      return p < .08 ? 'Everyone has this list.' : p < .2 ? 'Ten ideas. Each one is real work.' : p < .36 ? 'The old way: one chat per idea. You, babysitting all ten.' : p < .53 ? 'The new way: one work graph. In order, with what comes first.' : p < .62 ? 'It works out what done means for each one.' : p < .7 ? 'It asks you only what you alone can decide.' : p < .78 ? 'It learns your taste, so next time it does not have to ask.' : p < .89 ? 'Thought of something new? Add it any time. It finds its place.' : 'Now go inside one of them.';
    },
    render(p) {
      const E = (a, b) => ease(seg(p, a, b)), L = (a, b) => seg(p, a, b);
      const th = 0;
      const sOp = 1 - E(.08, .14);
       el.sheet.style.opacity = sOp; el.glow.style.opacity = 1 - E(.1, .2); el.dust.style.opacity = 1 - E(.08, .16);
      const rad = th * Math.PI / 180, co = Math.cos(rad), si = Math.sin(rad);
      const out = 1 - E(.9, .94), slide = E(.9, .94);
      const boxes = [];
      // ---- boxes of the cards
      for (let i = 0; i < 10; i++) {
        const six = i < 6, it = IT[i], c = el.cards[i];
        const dx0 = LX + LW / 2 - 640, dy0 = LY0 + i * LSTEP + LH / 2 - 360;
        let b = { cx: 640 + dx0 * co - dy0 * si, cy: 360 + dx0 * si + dy0 * co, w: LW, h: LH, rot: th };
        const tc = TC(i), j = SCJ(i);
        b = mb(b, { cx: tc[0] + j[0], cy: tc[1] + j[1], w: 240, h: 92, rot: RS(i) }, E(.09 + .003 * i, .19));
        b = mb(b, { cx: tc[0], cy: tc[1], w: 236, h: 250, rot: CR(i) }, E(.21 + .004 * i, .27 + .004 * i));
        b = mb(b, { cx: tc[0], cy: tc[1], w: six ? CW : 224, h: six ? BASE : 52, rot: six ? 0 : CR(i) * .5 }, E(.36 + .002 * i, .42));
        let g = 0, g1 = 0;
        if (six) {
          const fs = .415 + .005 * RANK[i], tf = E(fs, fs + .05), gs = .53 + .01 * RANK[i];
          g = E(gs, gs + .02); const hh = BASE + (TALL - BASE) * g;
          b = { cx: lerp(b.cx, it.d[0] + CW / 2, tf), cy: lerp(b.cy, it.d[1] + hh / 2, tf) - Math.sin(Math.PI * tf) * 26 * (RANK[i] % 2 ? -1 : 1), w: lerp(b.w, CW, tf), h: lerp(b.h, hh, tf), rot: lerp(b.rot, 0, tf) };
          b.fs = fs; b.gs = gs;
        } else {
          const k = i - 6, fs = .425 + .004 * k, tf = E(fs, fs + .055), lc = LC(k);
          b = { cx: lerp(b.cx, lc[0], tf), cy: lerp(b.cy, lc[1], tf), w: lerp(b.w, 224, tf), h: lerp(b.h, 52, tf), rot: lerp(b.rot, 0, tf) };
          b.fs = fs;
          if (i === 6) {
            const tw = E(.84, .87); g1 = E(.87, .885);
            const hh = lerp(52, BASE, tw) + (TALL - BASE) * g1, P0 = lc, P1 = [it.d[0] + CW / 2, it.d[1] + hh / 2], C = [820, 690];
            const u = 1 - tw;
            if (tw > 0) b = { cx: u * u * P0[0] + 2 * u * tw * C[0] + tw * tw * P1[0], cy: u * u * P0[1] + 2 * u * tw * C[1] + tw * tw * P1[1], w: lerp(224, CW, tw), h: hh, rot: 0, fs: b.fs }; else b.h = b.h;
            g = g1;
          }
        }
        b.g = g; boxes.push(b);
      }
      // ---- wires (endpoints follow the cards)
      const topLeft = i => { const b = boxes[i]; return [b.cx - b.w / 2, b.cy - b.h / 2, b.w]; };
      const land = i => i < 6 ? .465 + .005 * RANK[i] : 1;
      el.wires.forEach((w, n) => {
        const a = topLeft(w.f), b = topLeft(w.t), x1 = a[0] + a[2], y1 = a[1] + 30, x2 = b[0], y2 = b[1] + 30, c = Math.max(40, Math.abs(x2 - x1) / 2);
        w.p.setAttribute('d', `M${x1.toFixed(1)} ${y1.toFixed(1)} C${(x1 + c).toFixed(1)} ${y1.toFixed(1)} ${(x2 - c).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`);
        let draw;
        if (n < 6) { const lt = Math.max(land(w.f), land(w.t)); draw = L(lt - .005, lt + .02); }
        else if (n === 6) draw = L(.868, .885); else draw = L(.876, .89);
        w.p.style.strokeDashoffset = (1 - draw).toFixed(4);
        const goAmt = w.f === 1 ? E(.725, .735) : 0;
        w.p.style.stroke = mixHex(ofc('34343a'), ofc('4f7a4f'), goAmt);
        w.p.style.opacity = draw > 0 ? (n === 6 || n === 7 ? 1 : 1) * out : 0;
      });
      // ---- cards
      el.cards.forEach((c, i) => {
        const b = boxes[i], six = i < 6, it = IT[i];
        let cx = b.cx, cy = b.cy, w = b.w, h = b.h, rot = b.rot, op = 1;
        // idea frame grows around the text; chats; compact; graph
        const fr = i < 10 ? E(.1, .17) : 1;
        c.fr.style.opacity = fr;
        // later cards dim; the night card wakes
        if (!six) { op = lerp(1, .5, E(.46, .5)); if (i === 6) op = lerp(op, 1, E(.84, .86)); }
        // chapter end: everything but "Build the game" leaves
        let m = 0;
        if (i !== 0) { op *= out; cx += (cx - 640) * .25 * slide; cy += (cy - 360) * .25 * slide; }
        else {
          m = E(.93, .985);
          cx = lerp(cx, 640, m); cy = lerp(cy, 360, m); w = lerp(w, 340, m); h = lerp(h, 96, m);
          if (p >= .985) { cx = 640; cy = 360; w = 340; h = 96; }
        }
        c.style.width = w.toFixed(2) + 'px'; c.style.height = h.toFixed(2) + 'px';
        c.style.opacity = op.toFixed(3);
        c.style.transform = `translate(${(cx - w / 2).toFixed(2)}px,${(cy - h / 2).toFixed(2)}px) rotate(${rot.toFixed(2)}deg)`;
        c.style.zIndex = 10 + (i === 0 ? 5 : i);
        // text: sheet/idea (handwriting) -> chat title (old text) -> graph title
        const tChat = E(.2, .23), tCard = six ? L(b.fs + .01, b.fs + .035) : (i === 6 ? E(.84, .865) : 0);
        const o = c.o;
        const oa = E(.09 + .003 * i, .19);
        px(o, { left: lerp(36, 14, oa), top: lerp(13, 12, oa), width: Math.max(40, w - lerp(110, 28, oa)), fontSize: lerp(17, 16, oa) });
        o.style.opacity = ((.7 + .3 * oa) * (1 - tChat)).toFixed(3);
        px(c.rc, { left: 12, top: 15 }); c.rc.style.opacity = 1 - E(.09, .13);
        c.d.style.right = '16px'; c.d.style.top = '14px'; c.d.style.opacity = 1 - E(.09, .13);
        const fold = E(.36 + .002 * i, .42);
        const t0l = lerp(12, six ? 18 : 14, fold), t0t = lerp(9, six ? 14 : 7, fold), t0f = lerp(16, six ? 17 : 15, fold);
        const t0 = c.t0; t0.style.opacity = (tChat * (1 - tCard)).toFixed(3);
        px(t0, { left: t0l, top: t0t, width: w - (six ? 52 : 28), height: six ? 22 : lerp(20, 40, fold), fontSize: t0f });
        t0.style.whiteSpace = (!six && fold > .5) ? 'normal' : 'nowrap'; t0.style.fontWeight = six ? 590 : lerp(590, 500, fold);
        t0.style.color = six ? ofc('f7f8f8') : mixHex(ofc('f7f8f8'), ofc('c8ced8'), fold);
        const t = c.t; t.style.opacity = tCard; px(t, { left: 18, top: lerp(14, 37, m), width: w - 60, fontSize: 17 });
        t.style.color = mixHex(ofc('f7f8f8'), ofc('aab0ba'), i === 1 ? E(.725, .735) : 0); if (i === 0) t.style.color = mixHex(ofc('f7f8f8'), ofc('f2efe9'), m);
        t.style.fontWeight = 600;
        // chat window parts
        const chat = E(.21 + .004 * i, .25 + .004 * i) * (1 - E(.36, .4));
        c.bar.style.opacity = chat; c.bub.style.opacity = chat; c.chip.style.opacity = chat;
        const cnt = NB * L(.23, .355);
        c.bub.style.height = (h - 44 - 36 > 0 ? Math.min(BAREA, h - 80) : 0) + 'px';
        const area = Math.min(BAREA, Math.max(0, h - 80));
        c.col.style.transform = `translateY(${-Math.max(0, cnt * BSTEP - area).toFixed(1)}px)`;
        c.bs.forEach((bb, k) => { bb.style.opacity = clamp(cnt - k).toFixed(2); });
        // frames, states
        let rg = 0, ra = 0, ovd = 0;
        if (i === 1) { rg = E(.62, .635) * (1 - E(.635, .645)) + E(.715, .722) * (1 - E(.725, .735)); ra = E(.635, .645) * (1 - E(.715, .722)); ovd = E(.725, .735); }
        if (i === 0) rg = E(.735, .745);
        if (i === 0) { rg *= 1 - m; ovd *= 1 - m; }
        c.rg.style.opacity = rg; c.ra.style.opacity = ra; c.ovd.style.opacity = ovd;
        c.fr.style.boxShadow = i === 0 ? `0 18px 50px rgba(0,0,0,${(.5 * (1 - m)).toFixed(3)})` : '';
        if (it.l) {
          const gs = i === 6 ? .875 : b.gs, rev1 = L(gs + .006, gs + .016), rev2 = L(gs + .012, gs + .022), tgo = L(gs + .004, gs + .012);
          const fade = 1 - m * 1.4 > 0 ? 1 - Math.min(1, m * 1.6) : 0;
          c.tg.style.opacity = tgo * fade; c.l1.style.opacity = (rev1 > 0 ? 1 : 0) * fade; c.l2.style.opacity = (rev2 > 0 ? 1 : 0) * fade;
          c.l1.style.clipPath = `inset(0 ${((1 - rev1) * 100).toFixed(1)}% 0 0)`; c.l2.style.clipPath = `inset(0 ${((1 - rev2) * 100).toFixed(1)}% 0 0)`;
          c.k1.style.opacity = (rev1 > 0 ? 1 : 0) * fade; c.k2.style.opacity = (rev2 > 0 ? 1 : 0) * fade;
          c.k1.classList.toggle('on', i === 1 && p > .7); c.k2.classList.toggle('on', i === 1 && p > .725);
          c.sq.style.opacity = L(gs, gs + .01) * (1 - Math.min(1, m * 1.6));
          c.sq.style.background = i === 1 && p > .725 ? ofc('2a2e35') : ofc('191a1b'); c.sq.classList.toggle('dn', i === 1 && p > .725);
          c.sq.style.setProperty('--tk', 1); c.sq.firstChild; c.sq.style.boxShadow = i === 1 && p > .725 ? ('inset 0 0 0 1px ' + ofc('2a2e35')) : ('inset 0 0 0 1px ' + ofc('3e3e44'));
          c.sq.style.setProperty('opacity', (L(gs, gs + .01) * (1 - Math.min(1, m * 1.6))).toFixed(3));
          c.fsq.style.opacity = m; px(c.fsq, { right: 18, top: lerp(18, 41, m) });
          c.lk.style.opacity = i === 4 ? L(.77, .78) : 0;
        }
      });
      // sq tick marks for the done card
      el.cards[1].sq.style.setProperty('--x', 0);
      // ---- count (the old way)
      const chats = Math.round(10 * E(.2, .25)), msgs = Math.round(340 * L(.23, .355));
      const ctxt = `<em>${chats}</em> chats · <em>${msgs}</em> messages · <em>${chats}</em> things to babysit`;
      if (el.count._t !== ctxt) { el.count.innerHTML = ctxt; el.count._t = ctxt; }
      el.count.style.opacity = E(.2, .22) * (1 - E(.38, .41));
      el.later.style.opacity = E(.47, .5) * out;
      // ---- question
      const cb = boxes[1], cardBox = [cb.cx - cb.w / 2, cb.cy - cb.h / 2, cb.w, cb.h];
      const qa = E(.645, .665) * (1 - E(.7, .72));
      const qb = QBOX.map((v, k) => lerp(cardBox[k], v, qa));
      px(el.q, { width: qb[2], height: qb[3] }); el.q.style.transform = `translate(${qb[0].toFixed(1)}px,${qb[1].toFixed(1)}px)`;
      el.q.style.opacity = clamp(qa * 6) * out; el.q.inn.style.opacity = L(.655, .665) * (1 - L(.7, .705));
      el.q.style.zIndex = 8; el.q.inn.style.width = '444px';
      const sel = E(.694, .7);
      el.q.opts.forEach((o, k) => { const s = k === 0 ? sel : 0; o.cb.style.opacity = s; o.cb.style.transform = `scale(${lerp(.4, 1, s)})`; o.ring.style.opacity = s; o.style.opacity = k === 0 ? 1 : 1 - .6 * sel; });
      // cursor
      const cm = E(.672, .69), cs = 1 - .22 * Math.sin(Math.PI * L(.69, .696));
      el.cur.style.opacity = L(.668, .672) * (1 - L(.7, .704));
      el.cur.style.transform = `translate(${lerp(CUR0[0], CUR1[0], cm).toFixed(1)}px,${lerp(CUR0[1], CUR1[1], cm).toFixed(1)}px) scale(${cs.toFixed(3)})`;
      // pills
      const pw = el.pills.map(pl => pl._w || (pl._w = pl.offsetWidth || 230));
      const pf1 = E(.7, .72), pop1 = L(.698, .703);
      el.pills[0].style.opacity = pop1 * out;
      el.pills[0].style.transform = `translate(${lerp(PILL0[0] - pw[0] / 2, PS[0][0], pf1).toFixed(1)}px,${(lerp(PILL0[1], PS[0][1], pf1) - Math.sin(Math.PI * pf1) * 24).toFixed(1)}px)`;
      el.pills[0].pr.style.opacity = Math.sin(Math.PI * L(.745, .76)); 
      const tg = boxes[4], tagC = [tg.cx + tg.w / 2 - 14 - 50, tg.cy - tg.h / 2 + 60], pf2 = E(.77, .78);
      el.pills[1].style.opacity = L(.768, .772) * out;
      el.pills[1].style.transform = `translate(${lerp(tagC[0] - pw[1] / 2, PS[1][0], pf2).toFixed(1)}px,${(lerp(tagC[1] - 17, PS[1][1], pf2)).toFixed(1)}px)`;
      el.pills[1].pr.style.opacity = 0;
      el.kh.style.opacity = L(.698, .708) * out;
      // ghost question on the trailer
      const ga = E(.735, .75) * (1 - E(.765, .78));
      const tb = [tg.cx - tg.w / 2, tg.cy - tg.h / 2, tg.w, tg.h], gb = GBOX.map((v, k) => lerp(tb[k], v, ga));
      px(el.g, { width: gb[2], height: gb[3] }); el.g.style.transform = `translate(${gb[0].toFixed(1)}px,${gb[1].toFixed(1)}px)`;
      el.g.style.opacity = (clamp(ga * 6) * .55 * out).toFixed(3); el.g.inn.style.opacity = L(.745, .75) * (1 - L(.765, .77)); el.g.inn.style.width = '360px';
      const gsel = E(.758, .764);
      el.g.opts.forEach((o, k) => { const s = k === 0 ? gsel : 0; o.cb.style.opacity = s; o.cb.style.transform = `scale(${lerp(.4, 1, s)})`; o.ring.style.opacity = s; o.style.opacity = k === 0 ? 1 : 1 - .6 * gsel; });
      el.linkP.style.opacity = L(.748, .752) * (1 - L(.768, .775));
      // ---- add an idea
      const ia = E(.78, .8) * (1 - E(.865, .885)), n = Math.floor(L(.8, .835) * IT[6].old.length + 1e-6);
      el.in.style.opacity = ia; el.in.style.transform = `translateY(${((1 - E(.78, .8)) * 16).toFixed(1)}px)`;
      el.in.pl.style.opacity = 1 - L(.8, .803); el.in.txt.nodeValue = IT[6].old.slice(0, n);
      el.in.cr.style.opacity = n > 0 || p > .79 ? 1 : 0;
    },
  });
})();
