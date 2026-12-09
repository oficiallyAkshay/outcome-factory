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
  var NODE_W = 420;

  var GOALS = [{
    title: 'The game from my page is live on the App Store.',
    parts: [['The game', [0]], [' '], ['from my page', [1]], [' is '], ['live on the App Store', [2, 3]], ['.']],
    lines: [['The game plays start to end', 5], ['Every level matches the drawing', 6], ['Apple has approved it', 6], ['Anyone can download it', 6]],
    found: ['Sign the app so Apple trusts it', 'Fill in the privacy form', 'Set the price in 175 countries'],
    qs: [{ line: 1, title: 'Which look: pen, pixel or painted?', suggest: 'C', pick: 'C', choices: [{ key: 'A', label: 'Pen', detail: 'Keep your sketch as it is.', img: 'sketch-s.jpg' }, { key: 'B', label: 'Pixel', detail: 'Chunky retro squares.', img: 'pixel.png' }, { key: 'C', label: 'Painted', detail: 'Soft colour, like a picture book.', img: 'game-s.jpg' }] },
         { line: 3, title: 'Free or paid?', suggest: 'B', pick: 'B', choices: [{ key: 'A', label: 'Free', detail: 'Anyone can try it.' }, { key: 'B', label: 'Paid', detail: 'One price for everyone.' }] }]
  }, {
    title: 'Every customer hears back within the hour.',
    parts: [['Every customer', [0]], [' '], ['hears back', [1]], [' '], ['within the hour', [2]], ['.']],
    lines: [['Every past reply is in the help centre', 6], ['Replies are drafted in my voice', 6], ['Hard cases reach me with a summary', 5]],
    found: ['Connect the inbox', 'Sort 4,000 old emails by topic', "Test replies on last month's mail"],
    qs: [{ line: 1, title: 'Tone: warm or brief?', suggest: 'A', pick: 'A', choices: [{ key: 'A', label: 'Warm', detail: 'A friendly sentence first.' }, { key: 'B', label: 'Brief', detail: 'Straight to the answer.' }] },
         { line: 2, title: 'Hand-over rule for refunds', suggest: 'B', pick: 'B', choices: [{ key: 'A', label: 'Every refund', detail: 'I see all of them.' }, { key: 'B', label: 'Over 50 dollars', detail: 'Small ones go through.' }] }]
  }];
  GOALS.forEach(function (g) { g.total = g.lines.reduce(function (a, l) { return a + l[1]; }, 0); });

  function Scene(g, ok) {
    var S = { g: g, words: g.lines.map(function () { return ''; }), amber: [] };
    var CANCEL = {}; S.cancel = CANCEL;
    S.w = async function (ms) { await wait(ms); if (!ok()) throw CANCEL; };
    root.textContent = '';
    var stage = el('div', 'bd-stage appui'), left = el('div', 'bd-left');
    var cr = el('div', 'bd-crumb', 'New outcome'); cr.appendChild(el('i', null, 'Step 1'));
    left.appendChild(cr); left.appendChild(el('div', 'bd-q', 'What should be true when this is done?'));
    var say = el('div', 'bd-say'), sent = el('div', 'bd-sent'); say.appendChild(sent); left.appendChild(say);
    S.ph = g.parts.map(function (p) { var s = el('span', p[1] ? 'bd-ph' : null); sent.appendChild(s); return s; });
    S.sent = sent;
    S.count = el('div', 'bd-count'); left.appendChild(S.count);
    var right = el('div', 'bd-right'); S.cv = U.canvas({ width: '100%', height: '100%' }); right.appendChild(S.cv.el);
    S.found = el('div', 'bd-found'); right.appendChild(S.found);
    S.link = document.createElementNS(SVGNS, 'svg'); S.link.setAttribute('class', 'bd-link');
    S.cursor = el('div', 'bd-cursor');
    var ca = document.createElementNS(SVGNS, 'svg'); ca.setAttribute('viewBox', '0 0 24 24'); ca.setAttribute('width', 22); ca.setAttribute('height', 22);
    var cp = document.createElementNS(SVGNS, 'path'); cp.setAttribute('d', 'M5 3l14 8-6 2-3 6z'); cp.setAttribute('fill', '#fff'); cp.setAttribute('stroke', '#000'); cp.setAttribute('stroke-width', '1.5'); cp.setAttribute('stroke-linejoin', 'round'); ca.appendChild(cp); S.cursor.appendChild(ca);
    stage.appendChild(left); stage.appendChild(right); stage.appendChild(S.link); stage.appendChild(S.cursor);
    root.appendChild(stage); S.stage = stage;
    var cap = root.parentNode.querySelector('.bd-cap');
    if (!cap) { cap = el('p', 'bd-cap'); root.parentNode.insertBefore(cap, root.nextSibling); }
    cap.classList.remove('on'); cap.textContent = 'One sentence. Two answers. Then it is real.'; S.cap = cap;
    S.node = U.outcomeNode({ id: 'OF-1', title: g.title.replace(/\.$/, ''), width: NODE_W, lines: [], tickets: [], open: true });
    S.cv.add(S.node, 0, 0);
    S.k = 1.2;
    S.cv.setView({ x: 8, y: 34, k: S.k }, 0);
    S.node.el.style.opacity = 0; S.node.el.style.transition = 'opacity .6s';
    S.cv.setOrderNumbers(false);
    var dw = el('div', 'bd-dw', 'Done when'); S.dw = dw;
    S.dwOn = false;
    var placeDw = function () {
      var card = S.node.oc.querySelector('.oc-card'), rowsEl = S.node.oc.querySelector('.oc-rows');
      if (card && rowsEl && S.dwOn && dw.parentNode !== card) card.insertBefore(dw, rowsEl);
    };
    // The kit's state slot is "No ticket yet" / "Met at review": show nothing before work, and "Passed" once met.
    S.sync = function () {
      placeDw();
      var hd = S.node.oc.querySelector('.oc-hd');
      if (hd && S.reachedOn && !hd.querySelector('.bd-reach')) { var rc = el('div', 'bd-reach'); rc.appendChild(U.icon('tick')); rc.appendChild(document.createTextNode('Reached just now')); hd.appendChild(rc); }
      var rs = S.node.oc.querySelectorAll('.oc-row');
      S.words.forEach(function (w, i) {
        var no = rs[i] && rs[i].querySelector('.oc-none'); if (!no) return;
        if (no.textContent !== w) no.textContent = w; if (no.dataset.w !== w) no.dataset.w = w; if (no.hasAttribute('title')) no.removeAttribute('title');
      });
      S.amber.forEach(function (a) { var cs = rs[a.line] && rs[a.line].querySelectorAll('.oc-tk'); if (cs && cs[a.idx]) cs[a.idx].classList.add('bd-amb'); });
    };
    if (window.MutationObserver) new MutationObserver(S.sync).observe(S.node.oc, { childList: true, subtree: true });
    S.rows = function () { return S.node.oc.querySelectorAll('.oc-row'); };
    S.rowOn = function (i) { Array.prototype.forEach.call(S.rows(), function (r, j) { r.classList.toggle('bd-rowon', j === i); }); };
    S.setCount = function (lines, pieces, qs) {
      S.count.textContent = '';
      var add = function (n, t) { var s = el('span', 'bd-cp'); s.appendChild(el('b', null, String(n))); s.appendChild(document.createTextNode(' ' + t)); S.count.appendChild(s); };
      if (lines) add(lines, 'lines'); if (pieces) { S.count.appendChild(document.createTextNode(' · ')); add(pieces, 'pieces of work'); }
      if (qs) { S.count.appendChild(document.createTextNode(' · ')); var sp = el('span', 'bd-cp you'); sp.appendChild(el('b', null, String(qs))); sp.appendChild(document.createTextNode((qs === 1 ? ' question for you' : ' questions for you'))); S.count.appendChild(sp); }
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
      S.cursor.style.transform = 'translate(' + (r.left - s.left + Math.min(r.width * .6, 110)) + 'px,' + (r.top - s.top + r.height / 2) + 'px)';
    };
    S.ask = function (q) {
      var qe = U.question({ kind: 'single', as: 'node', id: 'OF-1', title: q.title, choices: q.choices.map(function (c) { return { key: c.key, label: c.label, detail: c.detail }; }), suggestion: q.suggest });
      q.choices.forEach(function (c) {
        if (!c.img) return; var op = qe.el.querySelector('.op[data-key="' + c.key + '"] .ot'); if (!op) return;
        var im = el('img', 'bd-opimg'); im.src = ASSETS + c.img; im.alt = c.label; op.appendChild(im);
      });
      qe.el.style.transform = 'scale(.7)'; qe.el.style.transformOrigin = '0 0';
      return { qe: qe, a: S.cv.askNode(S.node, qe.el, { dx: 14 }) };
    };
    return S;
  }

  function stillScene(g) {
    var S = Scene(g, function () { return true; });
    g.parts.forEach(function (p, i) { S.ph[i].textContent = p[0]; });
    S.node.el.style.opacity = 1; S.node.el.style.transition = 'none'; S.dwOn = true;
    g.lines.forEach(function (L) { S.node.addLine(L[0]); });
    S.words = g.lines.map(function () { return 'Passed'; });
    g.lines.forEach(function (L, i) { S.node.setLine(i, 'met'); });
    S.reachedOn = true; S.sync();
    S.setCount(g.lines.length, g.total, 2); S.cap.classList.add('on'); return S;
  }

  async function play(g, ok) {
    var S = Scene(g, ok), w = S.w, n = S.node;
    try {
      await w(500);
      var caret = el('i', 'bd-caret'); S.sent.appendChild(caret);
      for (var i = 0; i < g.parts.length; i++) { var t = g.parts[i][0]; for (var c = 1; c <= t.length; c++) { S.ph[i].textContent = t.slice(0, c); await w(45); } }
      caret.remove(); await w(600);
      // what done means
      n.el.style.opacity = 1; S.dwOn = true; S.sync(); await w(700);
      for (var l = 0; l < g.lines.length; l++) {
        n.addLine(g.lines[l][0]); S.setCount(l + 1);
        g.parts.forEach(function (p, pi) { S.ph[pi].classList.toggle('on', !!(p[1] && p[1].indexOf(l) >= 0)); });
        S.rowOn(l);
        var rows = S.rows(); g.parts.forEach(function (p, pi) { if (p[1] && p[1].indexOf(l) >= 0) S.drawLink(S.ph[pi], rows[l]); });
        await w(1050);
      }
      S.ph.forEach(function (p) { p.classList.remove('on'); }); S.rowOn(-1); await w(500);
      // the work: squares pop in, left to right; three things it found drift past underneath
      var fi = 0, showFound = function () { S.found.textContent = g.found[fi % g.found.length]; S.found.classList.add('on'); fi++; };
      showFound();
      var foundTimer = setInterval(function () { S.found.classList.remove('on'); setTimeout(function () { if (ok()) showFound(); }, 260); }, 1300);
      var pieces = 0;
      try {
        for (var m = 0; m < g.lines.length; m++) {
          S.rowOn(m);
          for (var j = 0; j < g.lines[m][1]; j++) { n.addLineTicket(m, { state: 'o' }); pieces++; S.setCount(g.lines.length, pieces); await w(95); }
          await w(180);
        }
        S.rowOn(-1); await w(500);
      } finally { clearInterval(foundTimer); }
      S.found.classList.remove('on'); await w(300);
      // two things are yours
      S.amber = g.qs.map(function (q) { return { line: q.line, idx: g.lines[q.line][1] - 1 }; });
      S.sync(); n.setLine(0, Array(g.lines[0][1]).fill('o')); S.sync(); // re-render so the marks apply
      await w(500);
      for (var qi = 0; qi < g.qs.length; qi++) {
        var q = g.qs[qi], fast = qi === 1;
        var A = S.ask(q); S.setCount(g.lines.length, g.total, qi + 1);
        await w(fast ? 500 : 800);
        var op = A.qe.el.querySelector('.op[data-key="' + q.pick + '"]');
        S.cursor.style.transitionDuration = '0ms'; S.cursor.style.opacity = 1; S.cursor.style.transform = 'translate(' + (S.stage.clientWidth - 60) + 'px,' + (S.stage.clientHeight - 60) + 'px)'; await w(60);
        S.cursorTo(op, fast ? 650 : 1000); await w(fast ? 750 : 1100);
        A.qe.pick(q.pick); await w(fast ? 350 : 600);
        A.qe.pressSend(); await w(300);
        A.a.close(); S.cursor.style.opacity = 0; await w(450);
        S.amber = S.amber.filter(function (a) { return a.line !== q.line; });
        n.setLine(q.line, Array(g.lines[q.line][1]).fill('o')); S.sync(); await w(400);
      }
      await w(300);
      // then it is real: the squares run, turn done, each line reads Passed
      for (var r = 0; r < g.lines.length; r++) {
        S.rowOn(r); var st = Array(g.lines[r][1]).fill('o');
        for (var s = 0; s < st.length; s++) { st[s] = 'r'; n.setLine(r, st.slice()); await w(130); st[s] = 'd'; n.setLine(r, st.slice()); }
        if (r === g.lines.length - 1) { n.setBadge('review', 'Checking the done-when lines'); await w(900); }
        S.words[r] = 'Passed'; n.setLine(r, 'met'); S.sync(); await w(450);
      }
      S.rowOn(-1); n.setBadge(null); S.reachedOn = true; S.sync();
      await w(900); S.cap.classList.add('on');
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
