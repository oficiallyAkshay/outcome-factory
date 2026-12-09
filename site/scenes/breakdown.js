(function () {
  'use strict';
  var root = document.querySelector('.breakdown');
  if (!root || !window.AppUI) return;
  var U = AppUI, reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var NODE_W = 420, C0 = 490, C1 = 752, P = 80;

  // lines: text, tickets (count). parts: sentence pieces, p = which line(s) it feeds.
  var GOALS = [{
    title: 'The game from my page is live on the App Store.',
    parts: [['The game', [0]], [' '], ['from my page', [1]], [' is '], ['live on the App Store', [2, 3]], ['.']],
    lines: [['The game plays start to end', 4], ['Every level matches the drawing', 5], ['Apple has approved it', 8], ['Anyone can download it', 6]],
    cards: [
      ['look', 'Which look: pen, pixel or painted?', 0, 0, 1, true],
      ['sign', 'Sign the app so Apple trusts it', 0, 1, 2], ['priv', 'Fill in the privacy form', 0, 2, 2], ['age', 'Set the age rating', 0, 3, 2],
      ['shots', 'Screenshots in 6 sizes', 0, 4, 2], ['exp', 'Answer the export question', 0, 5, 2],
      ['tax', 'Tax and bank forms', 0, 6, 3], ['price', 'Price: free or paid?', 0, 7, 3, true],
      ['send', 'Send it to Apple for review', 1, 3, 2], ['cc', 'Set the price in 175 countries', 1, 7, 3], ['rel', 'Release at midnight', 1, 5.4, 3]],
    wires: [['sign', 'send'], ['priv', 'send'], ['age', 'send'], ['shots', 'send'], ['exp', 'send'], ['price', 'cc'], ['tax', 'rel'], ['send', 'rel'], ['cc', 'rel']],
    total: 23
  }, {
    title: 'Every customer hears back within the hour.',
    parts: [['Every customer', [0]], [' '], ['hears back', [1]], [' '], ['within the hour', [2]], ['.']],
    lines: [['Every past reply is in the help centre', 5], ['Replies are drafted in my voice', 5], ['Hard cases reach me with a summary', 4]],
    cards: [
      ['inb', 'Connect the inbox', 0, 0, 0], ['tone', 'Tone: warm or brief?', 0, 1.6, 1, true], ['hand', 'Hand-over rule for refunds', 0, 3, 2, true],
      ['sort', 'Sort 4,000 old emails by topic', 1, 0, 0], ['hc', 'Write the help centre from them', 1, 1, 0],
      ['test', "Test replies on last month's mail", 1, 2, 1], ['sum', 'Send me a summary of each hard case', 1, 3, 2]],
    wires: [['inb', 'sort'], ['inb', 'hc'], ['inb', 'test'], ['tone', 'test'], ['hand', 'sum']],
    total: 14
  }];

  var stage, canvas, node, cap, left, sentEl, phEls, stats, link, cv, cards, gen, gi = 0;
  function dispose() { }

  function build(g) {
    root.textContent = '';
    stage = el('div', 'bd-stage appui');
    left = el('div', 'bd-left');
    var cr = el('div', 'bd-crumb', 'New outcome'); cr.appendChild(el('i', null, 'Step 1'));
    left.appendChild(cr); left.appendChild(el('div', 'bd-q', 'What should be true when this is done?'));
    var say = el('div', 'bd-say'); sentEl = el('div', 'bd-sent'); say.appendChild(sentEl); left.appendChild(say);
    phEls = g.parts.map(function (p) { var s = el('span', p[1] ? 'bd-ph' : null); sentEl.appendChild(s); return s; });
    stats = el('div', 'bd-stats');
    var defs = [['1', 'sentence'], ['0', 'lines'], ['0', 'tickets'], ['0', 'yours']];
    stats = { el: stats, items: defs.map(function (d, i) { var s = el('div', 'bd-stat' + (i === 3 ? ' you' : '')); var b = el('b', null, d[1] === 'sentence' ? '1' : '0'); s.appendChild(b); s.appendChild(el('span', null, d[1])); stats.appendChild(s); return { s: s, b: b }; }) };
    left.appendChild(stats.el); stats.items[0].s.classList.add('on');
    var right = el('div', 'bd-right');
    cv = U.canvas({ width: '100%', height: '100%' });
    right.appendChild(cv.el);
    link = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); link.setAttribute('class', 'bd-link');
    stage.appendChild(left); stage.appendChild(right); stage.appendChild(link);
    root.appendChild(stage);
    cap = root.parentNode.querySelector('.bd-cap');
    if (!cap) { cap = el('p', 'bd-cap'); root.parentNode.insertBefore(cap, root.nextSibling); }
    cap.classList.remove('on');
    cap.textContent = 'You wrote one sentence. It found the ' + g.total + ' things it takes, their order, and the ' + g.cards.filter(function (c) { return c[5]; }).length + ' that ' + (g.cards.filter(function (c) { return c[5]; }).length === 1 ? 'is' : 'are') + ' yours.';
    node = U.outcomeNode({ id: 'OF-1', title: g.title.replace(/\.$/, ''), width: NODE_W, lines: [], tickets: [], running: true, open: true });
    cv.add(node, 0, 0);
    cards = {};
    cv.setView({ x: 20, y: 20, k: 1 }, 0);
  }

  function fit(r, ms) {
    var W = cv.box.clientWidth, H = cv.box.clientHeight, pad = W < 500 ? 12 : 30;
    var k = Math.min(1, (W - pad * 2) / r.w, (H - pad * 2) / r.h);
    cv.setView({ x: (W - r.w * k) / 2 - r.x * k, y: (H - r.h * k) / 2 - r.y * k, k: k }, ms);
  }
  function worldRect(g, whole) {
    var h = node.el.offsetHeight || 260;
    if (!whole) return { x: 0, y: 0, w: NODE_W, h: h };
    var maxY = h, maxX = NODE_W;
    g.cards.forEach(function (c) { maxY = Math.max(maxY, c[3] * P + 70); maxX = Math.max(maxX, (c[2] ? C1 : C0) + 212); });
    return { x: 0, y: 0, w: maxX, h: maxY };
  }
  function cardEl(g, c, state) {
    var t = U.ticketCard({ id: 'OF-' + (2 + g.cards.indexOf(c)), title: c[1], state: state || 'n', tag: c[5] ? 'yours' : null });
    t.el.classList.add('bd-in'); return t;
  }
  function setStat(i, n) { stats.items[i].b.textContent = String(n); stats.items[i].s.classList.add('on'); }

  function drawLink(from, to) {
    var s = stage.getBoundingClientRect(), a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
    var x1 = a.right - s.left, y1 = a.bottom - s.top, x2 = b.left - s.left, y2 = b.top - s.top + b.height / 2, c = (x2 - x1) / 2;
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M' + x1 + ' ' + y1 + ' C' + (x1 + c) + ' ' + y1 + ' ' + (x2 - c) + ' ' + y2 + ' ' + x2 + ' ' + y2);
    var L = p.getTotalLength ? 600 : 600; p.style.strokeDasharray = L; p.style.strokeDashoffset = L;
    p.style.transition = 'stroke-dashoffset .5s cubic-bezier(.2,.8,.2,1), opacity .5s .5s';
    link.appendChild(p);
    requestAnimationFrame(function () { requestAnimationFrame(function () { p.style.strokeDashoffset = 0; p.style.opacity = 0; }); });
    setTimeout(function () { if (p.parentNode) p.parentNode.removeChild(p); }, 1300);
  }
  function lineRow(i) { var rows = node.el.querySelectorAll('.oc-ln, .oc-line, .oc-dw li, li'); return rows[i] || node.el; }

  function final(g) { // finished still
    build(g);
    var cs = ''; g.parts.forEach(function (p, i) { phEls[i].textContent = p[0]; });
    g.lines.forEach(function (l) { node.addLine(l[0]); });
    g.lines.forEach(function (l, i) { for (var j = 0; j < l[1]; j++) node.addLineTicket(i, { state: 'o', place: j + 1 }); });
    cv.setOrderNumbers(true);
    g.cards.forEach(function (c) { var t = cardEl(g, c, c[5] ? 'q' : 'n'); t.el.classList.remove('bd-in'); cards[c[0]] = t; cv.add(t, c[2] ? C1 : C0, c[3] * P); cv.wire(node, t); });
    g.wires.forEach(function (w) { cv.wire(cards[w[0]], cards[w[1]], { draw: 0 }); });
    setStat(1, g.lines.length); setStat(2, g.total); setStat(3, g.cards.filter(function (c) { return c[5]; }).length);
    fit(worldRect(g, true), 0); cap.classList.add('on');
  }

  async function play(g, ok) {
    build(g); await wait(300); if (!ok()) return;
    // type the sentence
    var caret = el('i', 'bd-caret'); sentEl.appendChild(caret);
    for (var i = 0; i < g.parts.length; i++) {
      var t = g.parts[i][0];
      for (var c = 1; c <= t.length; c++) { if (!ok()) return; phEls[i].textContent = t.slice(0, c); await wait(24); }
    }
    caret.remove(); await wait(250);
    fit(worldRect(g, false), 0);
    // wave 1
    var li = 0;
    for (var l = 0; l < g.lines.length; l++) {
      if (!ok()) return;
      node.addLine(g.lines[l][0]);
      var feeders = g.parts.map(function (p, i) { return p[1] && p[1].indexOf(l) >= 0 ? i : -1; }).filter(function (i) { return i >= 0; });
      phEls.forEach(function (p) { p.classList.remove('on'); });
      feeders.forEach(function (i) { phEls[i].classList.add('on'); drawLink(phEls[i], lineRow(l)); });
      setStat(1, l + 1);
      fit(worldRect(g, false), 300);
      await wait(520);
    }
    phEls.forEach(function (p) { p.classList.remove('on'); });
    await wait(200);
    // wave 2
    var n = 0, yoursN = 0;
    fit(worldRect(g, true), 900);
    for (var m = 0; m < g.lines.length; m++) {
      if (!ok()) return;
      var cnt = g.lines[m][1], named = g.cards.filter(function (c) { return c[4] === m; }), placed = 0;
      for (var j = 0; j < cnt; j++) {
        if (!ok()) return;
        node.addLineTicket(m, { state: 'o', place: j + 1 }); n++; setStat(2, n);
        if (j < named.length) { var c0 = named[j], t = cardEl(g, c0, 'n'); cards[c0[0]] = t; cv.add(t, c0[2] ? C1 : C0, c0[3] * P); cv.wire(node, t, { draw: 300 }); }
        await wait(cnt > 5 ? 55 : 80);
      }
      // any named cards beyond cell count
      named.slice(cnt).forEach(function (c0) { var t = cardEl(g, c0, 'n'); cards[c0[0]] = t; cv.add(t, c0[2] ? C1 : C0, c0[3] * P); cv.wire(node, t); });
      await wait(260);
    }
    await wait(250);
    // wave 3
    cv.setOrderNumbers(true);
    for (var w = 0; w < g.wires.length; w++) { if (!ok()) return; cv.wire(cards[g.wires[w][0]], cards[g.wires[w][1]], { draw: 500 }); await wait(130); }
    await wait(300);
    var yours = g.cards.filter(function (c) { return c[5]; });
    for (var y = 0; y < yours.length; y++) { if (!ok()) return; cards[yours[y][0]].setState('q'); setStat(3, y + 1); await wait(420); }
    cap.classList.add('on');
    await wait(3600); if (!ok()) return;
    cap.classList.remove('on'); stage.classList.add('bd-fade'); await wait(600);
  }

  var io = null;
  function start() {
    if (reduced) { final(GOALS[0]); return; }
    var live = false, token = 0;
    new IntersectionObserver(function (es) {
      var e = es[0];
      if (e.isIntersecting && !live) {
        live = true; var my = ++token;
        (async function () { while (live && my === token) { await play(GOALS[gi % GOALS.length], function () { return live && my === token; }); if (live && my === token) gi++; } })();
      } else if (!e.isIntersecting) live = false;
    }, { threshold: 0.3 }).observe(root);
    final(GOALS[0]);
  }
  start();
})();
