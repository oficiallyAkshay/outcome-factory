(function () {
  'use strict';
  var root = document.querySelector('.breakdown');
  if (!root || !window.AppUI) return;
  var U = AppUI, reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var SVGNS = 'http://www.w3.org/2000/svg';
  var me = document.currentScript || document.querySelector('script[src*="breakdown.js"]');
  var ASSETS = me && me.src ? me.src.replace(/scenes\/breakdown\.js.*$/, 'assets/') : 'assets/';
  var NODE_W = 420, GX = 480, GW = 560, ROWH = 74, GAP = 26;

  var GOALS = [{
    title: 'The game from my page is live on the App Store.',
    parts: [['The game', [0]], [' '], ['from my page', [1]], [' is '], ['live on the App Store', [2, 3]], ['.']],
    lines: [
      { text: 'The game plays start to end', n: 4, named: [] },
      { text: 'Every level matches the drawing', n: 5, named: ['Paint all 8 levels'], q: {
        title: 'Which look: pen, pixel or painted?', suggest: 'C',
        choices: [{ key: 'A', label: 'Pen', detail: 'Keep your sketch as it is.', img: 'sketch-s.jpg' }, { key: 'B', label: 'Pixel', detail: 'Chunky retro squares.', img: 'pixel.png' }, { key: 'C', label: 'Painted', detail: 'Soft colour, like a picture book.', img: 'game-s.jpg' }], pick: 'C' } },
      { text: 'Apple has approved it', n: 8, named: ['Sign the app so Apple trusts it', 'Fill in the privacy form', 'Answer the export question'] },
      { text: 'Anyone can download it', n: 6, named: ['Set the price in 175 countries'], q: {
        title: 'Price: free or paid?', suggest: 'B', choices: [{ key: 'A', label: 'Free', detail: 'Anyone can try it.' }, { key: 'B', label: 'Paid', detail: 'One price for everyone.' }], pick: 'B' } }
    ],
    wires: [['Paint all 8 levels', 'Sign the app so Apple trusts it'], ['Sign the app so Apple trusts it', 'Answer the export question'], ['Answer the export question', 'Set the price in 175 countries']]
  }, {
    title: 'Every customer hears back within the hour.',
    parts: [['Every customer', [0]], [' '], ['hears back', [1]], [' '], ['within the hour', [2]], ['.']],
    lines: [
      { text: 'Every past reply is in the help centre', n: 5, named: ['Connect the inbox', 'Sort 4,000 old emails by topic'] },
      { text: 'Replies are drafted in my voice', n: 5, named: ["Test replies on last month's mail"], q: {
        title: 'Tone: warm or brief?', suggest: 'A', choices: [{ key: 'A', label: 'Warm', detail: 'A friendly sentence first.' }, { key: 'B', label: 'Brief', detail: 'Straight to the answer.' }], pick: 'A' } },
      { text: 'Hard cases reach me with a summary', n: 4, named: ['Send me a summary of each hard case'], q: {
        title: 'Hand-over rule for refunds', suggest: 'B', choices: [{ key: 'A', label: 'Every refund', detail: 'I see all of them.' }, { key: 'B', label: 'Over 50 dollars', detail: 'Small ones go through.' }], pick: 'B' } }
    ],
    wires: [['Connect the inbox', 'Sort 4,000 old emails by topic'], ['Sort 4,000 old emails by topic', "Test replies on last month's mail"], ["Test replies on last month's mail", 'Send me a summary of each hard case']]
  }];
  GOALS.forEach(function (g) {
    g.total = g.lines.reduce(function (a, l) { return a + l.n; }, 0);
    var y = 0;
    g.lines.forEach(function (L) {
      L.items = [];
      for (var i = 0; i < L.n; i++) { var nm = L.named[i] || null; L.items.push({ name: nm, w: (nm || (L.q && i === 0)) ? 212 : 100, gap: !!(L.q && i < 2) }); }
      var x = 0, row = 0;
      L.items.forEach(function (it) { if (x && x + it.w > GW) { x = 0; row++; } it.x = GX + 12 + x; it.y = y + 12 + row * ROWH; x += it.w + 8; });
      L.box = { x: GX, y: y, w: GW + 24, h: (row + 1) * ROWH + 14 }; y += L.box.h + GAP;
    });
    g.H = y - GAP;
    g.nodeY = Math.max(0, Math.round((g.H - 300) / 2));
  });

  function Scene(g, ok) {
    var S = { g: g, ok: ok, cards: {} };
    var CANCEL = {};
    S.w = async function (ms) { await wait(ms); if (!ok()) throw CANCEL; };
    S.cancel = CANCEL;
    root.textContent = '';
    var stage = el('div', 'bd-stage appui'), left = el('div', 'bd-left');
    var cr = el('div', 'bd-crumb', 'New outcome'); cr.appendChild(el('i', null, 'Step 1'));
    left.appendChild(cr); left.appendChild(el('div', 'bd-q', 'What should be true when this is done?'));
    var say = el('div', 'bd-say'), sent = el('div', 'bd-sent'); say.appendChild(sent); left.appendChild(say);
    S.ph = g.parts.map(function (p) { var s = el('span', p[1] ? 'bd-ph' : null); sent.appendChild(s); return s; });
    S.sent = sent;
    var sw = el('div', 'bd-stats'); S.stat = [];
    [['1', 'sentence'], ['0', 'lines'], ['0', 'tickets'], ['0', 'questions for you']].forEach(function (d, i) {
      var s = el('div', 'bd-stat' + (i === 3 ? ' you' : '')), b = el('b', null, d[0]); s.appendChild(b); s.appendChild(el('span', null, d[1])); sw.appendChild(s); S.stat.push({ s: s, b: b });
    });
    S.stat[0].s.classList.add('on'); left.appendChild(sw);
    var right = el('div', 'bd-right'); S.cv = U.canvas({ width: '100%', height: '100%' }); right.appendChild(S.cv.el);
    S.link = document.createElementNS(SVGNS, 'svg'); S.link.setAttribute('class', 'bd-link');
    S.cursor = el('div', 'bd-cursor');
    var ca = document.createElementNS(SVGNS, 'svg'); ca.setAttribute('viewBox', '0 0 24 24'); ca.setAttribute('width', 22); ca.setAttribute('height', 22);
    var cp = document.createElementNS(SVGNS, 'path'); cp.setAttribute('d', 'M5 3l14 8-6 2-3 6z'); cp.setAttribute('fill', '#fff'); cp.setAttribute('stroke', '#000'); cp.setAttribute('stroke-width', '1.5'); cp.setAttribute('stroke-linejoin', 'round'); ca.appendChild(cp); S.cursor.appendChild(ca);
    stage.appendChild(left); stage.appendChild(right); stage.appendChild(S.link); stage.appendChild(S.cursor);
    root.appendChild(stage); S.stage = stage;
    var cap = root.parentNode.querySelector('.bd-cap');
    if (!cap) { cap = el('p', 'bd-cap'); root.parentNode.insertBefore(cap, root.nextSibling); }
    cap.classList.remove('on'); cap.textContent = 'You wrote one sentence and answered ' + g.lines.filter(function (l) { return l.q; }).length + ' questions. It found the other ' + g.total + ' things.';
    S.cap = cap;
    S.node = U.outcomeNode({ id: 'OF-1', title: g.title.replace(/\.$/, ''), width: NODE_W, lines: [], tickets: [], running: true, open: true });
    S.cv.add(S.node, 0, g.nodeY);
    S.nodeRect = { x: 0, y: g.nodeY, w: NODE_W, h: 300 };
    S.cv.setView({ x: 20, y: 20, k: 1 }, 0);
    // groups and cards (all built now, shown as the plan reaches them)
    var k = 2;
    g.lines.forEach(function (L, li) {
      var gb = el('div', 'bd-grp'); gb.style.width = L.box.w + 'px'; gb.style.height = L.box.h + 'px';
      L.grp = { el: gb, portY: 20 }; S.cv.add(L.grp, L.box.x, L.box.y); gb.style.opacity = 0;
      L.items.forEach(function (it) {
        var t = U.ticketCard({ id: 'OF-' + (k++), title: 'x', state: 'n', width: it.w, tag: it.gap ? '?' : null });
        t.el.classList.add('bd-sk'); if (it.gap) t.el.classList.add('bd-gap');
        t.el.style.opacity = 0; S.cv.add(t, it.x, it.y); it.card = t;
        if (it.name) S.cards[it.name] = t;
      });
    });
    S.fit = function (r, ms, maxk) {
      var W = S.cv.box.clientWidth, H = S.cv.box.clientHeight, pad = W < 500 ? 10 : 24, kk = Math.min(maxk || 1.1, (W - pad * 2) / r.w, (H - pad * 2) / r.h);
      S.cv.setView({ x: (W - r.w * kk) / 2 - r.x * kk, y: (H - r.h * kk) / 2 - r.y * kk, k: kk }, ms);
    };
    S.overview = function (ms) { S.fit({ x: 0, y: 0, w: GX + GW + 24, h: g.H }, ms, 1); };
    S.stat_ = function (i, n) { S.stat[i].b.textContent = String(n); S.stat[i].s.classList.add('on'); };
    S.rows = function () { return S.node.el.querySelectorAll('.oc-row'); };
    S.rowOn = function (i) { Array.prototype.forEach.call(S.rows(), function (r, j) { r.classList.toggle('bd-rowon', j === i); }); };
    S.tickets = 0;
    S.show = function (it, named) {
      it.card.el.style.opacity = ''; it.card.el.classList.add('bd-in');
      S.tickets++; S.stat_(2, S.tickets);
    };
    S.name = function (it) {
      var c = it.card; c.el.classList.remove('bd-sk', 'bd-gap'); var tk = c.el.querySelector('.tk'); if (tk) tk.remove();
      c.setTitle(it.name); pop(c.el);
    };
    S.resolveGap = function (L) { L.items.forEach(function (it) { if (it.gap) { it.card.el.classList.remove('bd-gap'); var tk = it.card.el.querySelector('.tk'); if (tk) tk.remove(); } }); };
    function pop(e) { e.classList.remove('bd-pulse'); void e.offsetWidth; e.classList.add('bd-pulse'); }
    S.lineCount = function (L, li) { // the line's ticket squares in the outcome card
      for (var j = 0; j < L.n; j++) S.node.addLineTicket(li, { state: 'o', place: j + 1 });
    };
    S.drawLink = function (from, to) {
      var s = S.stage.getBoundingClientRect(), a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
      var x1 = a.right - s.left, y1 = a.bottom - s.top, x2 = b.left - s.left, y2 = b.top - s.top + b.height / 2, c = Math.max(40, Math.abs(x2 - x1) / 2);
      var p = document.createElementNS(SVGNS, 'path');
      p.setAttribute('d', 'M' + x1 + ' ' + y1 + ' C' + (x1 + c) + ' ' + y1 + ' ' + (x2 - c) + ' ' + y2 + ' ' + x2 + ' ' + y2);
      p.style.strokeDasharray = 900; p.style.strokeDashoffset = 900; p.style.transition = 'stroke-dashoffset .6s cubic-bezier(.2,.8,.2,1), opacity .5s .7s';
      S.link.appendChild(p);
      requestAnimationFrame(function () { requestAnimationFrame(function () { p.style.strokeDashoffset = 0; p.style.opacity = 0; }); });
      setTimeout(function () { if (p.parentNode) p.parentNode.removeChild(p); }, 1500);
    };
    S.cursorTo = function (target, ms) {
      var s = S.stage.getBoundingClientRect(), r = target.getBoundingClientRect();
      S.cursor.style.transitionDuration = ms + 'ms';
      S.cursor.style.transform = 'translate(' + (r.left - s.left + Math.min(r.width * .6, 90)) + 'px,' + (r.top - s.top + r.height / 2) + 'px)';
    };
    S.ask = function (L) {
      var q = L.q, qe = U.question({ kind: 'single', as: 'node', id: 'OF-1', title: q.title, choices: q.choices.map(function (c) { return { key: c.key, label: c.label, detail: c.detail }; }), suggestion: q.suggest });
      q.choices.forEach(function (c) {
        if (!c.img) return; var op = qe.el.querySelector('.op[data-key="' + c.key + '"] .ot'); if (!op) return;
        var im = el('img', 'bd-opimg'); im.src = ASSETS + c.img; im.alt = c.label; op.appendChild(im);
      });
      var a = S.cv.askNode(L.grp, qe.el, { dx: 34 });
      return { qe: qe, a: a };
    };
    return S;
  }

  function stillScene(g) {
    var S = Scene(g, function () { return true; });
    g.parts.forEach(function (p, i) { S.ph[i].textContent = p[0]; });
    g.lines.forEach(function (L, li) { S.node.addLine(L.text); S.lineCount(L, li); L.grp.el.style.opacity = 1; L.items.forEach(function (it) { it.card.el.style.opacity = ''; if (it.name) { S.name(it); } else if (it.gap) S.resolveGap(L); }); });
    S.cv.setOrderNumbers(true);
    g.wires.forEach(function (w) { S.cv.wire(S.cards[w[0]], S.cards[w[1]]); });
    S.stat_(1, g.lines.length); S.stat_(2, g.total); S.stat_(3, g.lines.filter(function (l) { return l.q; }).length);
    S.overview(0); S.cap.classList.add('on'); return S;
  }

  async function play(g, ok) {
    var S = Scene(g, ok), w = S.w, cv = S.cv;
    try {
      await w(400);
      var caret = el('i', 'bd-caret'); S.sent.appendChild(caret);
      for (var i = 0; i < g.parts.length; i++) { var t = g.parts[i][0]; for (var c = 1; c <= t.length; c++) { S.ph[i].textContent = t.slice(0, c); await w(42); } }
      caret.remove(); await w(600);
      // wave 1: the done-when lines, one at a time, each tied to its phrase
      S.fit(S.nodeRect, 0, 1.15);
      for (var l = 0; l < g.lines.length; l++) {
        S.node.addLine(g.lines[l].text); S.stat_(1, l + 1);
        var rows = S.rows();
        g.parts.forEach(function (p, pi) { S.ph[pi].classList.toggle('on', !!(p[1] && p[1].indexOf(l) >= 0)); });
        S.rowOn(l);
        g.parts.forEach(function (p, pi) { if (p[1] && p[1].indexOf(l) >= 0) S.drawLink(S.ph[pi], rows[l]); });
        await w(950);
      }
      S.ph.forEach(function (p) { p.classList.remove('on'); }); S.rowOn(-1); await w(400);
      // wave 2: tickets. A line with a question goes first; the answer shapes it.
      var order = [];
      g.lines.forEach(function (L, i) { if (L.q) order.push(i); });
      var done = {};
      async function fill(li) {
        var L = g.lines[li]; done[li] = true;
        L.grp.el.style.opacity = 1; S.rowOn(li);
        S.fit({ x: GX - 20, y: L.box.y - 10, w: L.box.w + 40, h: L.box.h + 20 }, 700, 1);
        await w(500);
        S.lineCount(L, li);
        for (var j = 0; j < L.items.length; j++) { var it = L.items[j]; if (L.q && it.gap && !L.answered) { S.show(it); } else if (!it.name) { S.show(it); await w(70); } }
        // the named ones, one beat each
        for (var n = 0; n < L.items.length; n++) {
          var it2 = L.items[n]; if (!it2.name) continue;
          if (L.q && !L.answered) continue;
          S.show(it2); await w(250);
          S.fit({ x: it2.x - 100, y: it2.y - 70, w: it2.w + 200, h: 220 }, 600, 1.15); await w(500);
          S.name(it2); await w(850);
        }
        S.rowOn(-1);
      }
      async function question(li) {
        var L = g.lines[li], q = L.q, fast = li === 3 || g.lines.length === 3 && li === 2;
        L.grp.el.style.opacity = 1; S.rowOn(li);
        S.fit({ x: GX - 20, y: L.box.y - 10, w: L.box.w + 40, h: L.box.h + 20 }, 700, 1); await w(450);
        S.lineCount(L, li);
        L.items.forEach(function (it) { if (!it.name || it.gap) S.show(it); });
        for (var jj = 0; jj < L.items.length; jj++) { if (!L.items[jj].card.el.style.opacity === false) { } }
        await w(600);
        var A = S.ask(L); S.stat_(3, ++S.asked || (S.asked = 1));
        var qh = A.qe.el.offsetHeight || 380;
        S.fit({ x: GX + 140, y: L.box.y - 12, w: L.box.w + 34 + 330 - 140, h: Math.max(qh, L.box.h) + 24 }, 800, 1); await w(900);
        var op = A.qe.el.querySelector('.op[data-key="' + q.pick + '"]');
        S.cursor.style.opacity = 1; S.cursorTo(op, 1);
        S.cursor.style.transitionDuration = '0ms'; S.cursor.style.transform = 'translate(' + (S.stage.clientWidth - 40) + 'px,' + (S.stage.clientHeight - 40) + 'px)'; await w(60);
        S.cursorTo(op, fast ? 700 : 1000); await w(fast ? 850 : 1150);
        A.qe.pick(q.pick); await w(fast ? 350 : 600);
        A.qe.pressSend(); await w(300);
        A.a.close(); S.cursor.style.opacity = 0; await w(450);
        L.answered = true; S.resolveGap(L);
        // the answer shapes the plan: the named ticket tied to it appears
        for (var n = 0; n < L.items.length; n++) {
          var it = L.items[n]; if (!it.name) continue;
          S.fit({ x: it.x - 100, y: it.y - 70, w: it.w + 200, h: 220 }, 600, 1.15); await w(500);
          S.name(it); await w(900);
        }
        S.rowOn(-1);
      }
      for (var oi = 0; oi < order.length; oi++) {
        var li = order[oi];
        if (oi === 1) { // lines without a question fill between the two asks
          for (var x = 0; x < g.lines.length; x++) if (!g.lines[x].q) await fill(x);
        }
        await question(li);
      }
      // wave 3: the order
      S.overview(900); await w(1000);
      cv.setOrderNumbers(true); await w(600);
      for (var k = 0; k < g.wires.length; k++) { cv.wire(S.cards[g.wires[k][0]], S.cards[g.wires[k][1]], { draw: 700 }); await w(850); }
      await w(300); S.cap.classList.add('on');
      await w(3200);
      S.cap.classList.remove('on'); S.stage.classList.add('bd-fade'); await w(700);
    } catch (e) { if (e !== S.cancel) throw e; }
  }

  function start() {
    if (reduced) { stillScene(GOALS[0]); return; }
    var live = false, token = 0, gi = 0;
    stillScene(GOALS[0]);
    new IntersectionObserver(function (es) {
      var e = es[0];
      if (e.isIntersecting && !live) {
        live = true; var my = ++token;
        (async function () { while (live && my === token) { await play(GOALS[gi % GOALS.length], function () { return live && my === token; }); if (live && my === token) gi++; } })();
      } else if (!e.isIntersecting) live = false;
    }, { threshold: 0.3 }).observe(root);
  }
  start();
})();
