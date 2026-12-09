/* Hero scene: one move, repeated until the visitor predicts it.
   Several small things finish, fold into one, and that one is now one of several small things. Prefix cp. */
(function () {
  'use strict';
  var root = document.querySelector('.compound');
  if (!root || !window.AppUI) return;
  var U = AppUI, stage = root.querySelector('.cp-stage'), capEl = root.querySelector('.cp-cap');
  var rail = [].slice.call(root.querySelectorAll('.cp-rail li')), counter = rail[4].querySelector('small');
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var EASE = 'cubic-bezier(.45,0,.2,1)';

  var cv = U.canvas({});
  stage.appendChild(cv.el);
  var host = cv.world; host.classList.add('cp-fadeall');
  var lab = document.createElement('div'); lab.className = 'cp-lab';
  var labB = document.createElement('b'), labS = document.createElement('span'), labI = document.createElement('i');
  lab.appendChild(labB); lab.appendChild(labS); lab.appendChild(labI); stage.appendChild(lab);
  var hist = document.createElement('div'); hist.className = 'appui oc cp-hist'; stage.appendChild(hist);

  var W, H, cx, cy, Fr, Fc;
  function size() { W = stage.clientWidth; H = stage.clientHeight; cx = W / 2; cy = Math.round(H * 0.56); Fr = Math.min(1, (W - 24) / 830); Fc = Math.min(1, (W - 24) / 500); }
  size();

  // ---- items: a real component in a wrapper we move with the Web Animations API ---------------------------------------
  function tf(it, x, y, s) { return 'translate(' + x + 'px,' + y + 'px) scale(' + s + ') translate(-50%,-50%)'; }
  function mk(node, x, y, s, o) {
    var d = document.createElement('div'); d.className = 'cp-it'; d.appendChild(node.el); host.appendChild(d);
    var it = { d: d, n: node, cx: x, cy: y, s: s, o: o };
    it.w = d.offsetWidth; it.h = d.offsetHeight; d.style.transform = tf(it, x, y, s); d.style.opacity = o; return it;
  }
  function go(it, t, ms, delay) {
    it.h = it.d.offsetHeight;
    var from = { transform: tf(it, it.cx, it.cy, it.s), opacity: it.o };
    var to = { cx: it.cx, cy: it.cy, s: it.s, o: it.o }; for (var k in t) to[k] = t[k];
    it.cx = to.cx; it.cy = to.cy; it.s = to.s; it.o = to.o;
    var end = { transform: tf(it, to.cx, to.cy, to.s), opacity: to.o };
    it.d.style.transform = end.transform; it.d.style.opacity = end.opacity;
    if (reduced || !ms) return Promise.resolve();
    var a = it.d.animate([from, end], { duration: ms, easing: EASE, delay: delay || 0, fill: 'backwards' });
    return a.finished.catch(function () {});
  }
  function rm(it) { if (it && it.d.parentNode) it.d.parentNode.removeChild(it.d); }
  function cellsOf(it) { return [].slice.call(it.d.querySelectorAll('.oc-row .oc-tk')); }
  function centreOf(e) { var a = e.getBoundingClientRect(), b = stage.getBoundingClientRect(); return { x: a.left - b.left + a.width / 2, y: a.top - b.top + a.height / 2, w: a.width }; }
  function topOf(it) { return it.cy - it.h * it.s / 2; }

  // ---- run control -----------------------------------------------------------------------------------------------------
  var gen = 0, STOP = {};
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, reduced ? 0 : ms); }); }
  var myGen = 0;
  function A(p) { return Promise.resolve(p).then(function (v) { if (myGen !== gen) throw STOP; return v; }); }

  // ---- chrome: label on the canvas, rail, caption, history ------------------------------------------------------------
  function setLabel(name, sub, topY, now) {
    var apply = function () { labB.textContent = name; labS.textContent = sub; lab.style.top = Math.max(8, topY - 98) + 'px'; lab.classList.add('on'); };
    if (now || reduced) { apply(); return; }
    lab.classList.remove('on'); var g = gen; setTimeout(function () { if (g === gen) apply(); }, 230);
  }
  function setRail(i, level) {
    rail.forEach(function (li, j) { li.classList.toggle('on', j === i); li.classList.toggle('lit', j < i); });
    counter.textContent = level ? 'Level ' + level : '';
  }
  function cap(t) { if (capEl.textContent !== t) capEl.textContent = t; }
  function addSq() { if (hist.children.length < 14) hist.appendChild(U.cell('d')); }

  // ---- the content -----------------------------------------------------------------------------------------------------
  var TITLES = { 4: 'The game is out everywhere', 5: 'The studio pays for itself', 6: 'Five games in five years', 7: "A life's work", 8: 'Level 8', 9: 'Level 9' };
  var SIBS = { 5: ['A second game is out', 'A third game is out'], 6: ['Games four and five are out', 'A fan community runs itself'], 7: ['A craft you can teach', 'A name people trust'], 8: ['Done', 'Done'], 9: ['Done', 'Done'] };
  function compound(title, kids, holds) { return U.outcomeNode({ id: 'OF-11', title: title, kids: kids.map(function (t, i) { return { id: 'OF-' + (30 + i), title: t, holds: !!holds && i === 0 }; }) }); }
  function reachedCard(title, id) { var n = U.outcomeNode({ id: id || 'OF-13', title: title }); n.setReached(true); return n; }
  var LINE = function (t, st) { return { text: t, met: st === 'met', tickets: st === 'met' ? ['d', 'd', 'd'] : ['o', 'o', 'o'] }; };
  var lineCard = function (t) { var n = U.outcomeNode({ id: 'OF-1', title: '', open: true, lines: [LINE(t, 'todo')] }); n.el.classList.add('cp-line'); return n; };
  var ticket = function (t, st) { return U.ticketCard({ id: 'OF-' + (100 + Math.floor(Math.random() * 90)), title: t, state: st || 'n', width: 212 }); };

  var firstTicket = null;
  function clearAll() { host.replaceChildren(host.querySelector('.gwires') || document.createElement('i')); hist.replaceChildren(); lab.classList.remove('on'); }
  function showTicketFrame() {
    clearAll(); size(); host.style.opacity = 1;
    firstTicket = mk(ticket('Draw the app icon', 'r'), cx, cy, 2.0 * Fr, 1);
    setLabel('Ticket', 'one piece of work', cy - 52 * 2.0 * Fr, true); setRail(0); cap('One small piece of work.');
  }
  function showStill() {
    clearAll(); size(); host.style.opacity = 1;
    var c = mk(compound(TITLES[4], ['The game is live on the App Store', 'Live on Google Play', 'A website that sells it']), cx, cy, 1.15 * Fc, 1);
    setLabel('Compound outcome', 'an outcome made of outcomes', topOf(c), true);
    rail.forEach(function (li) { li.classList.add('lit'); li.classList.remove('on'); }); rail[3].classList.add('on'); counter.textContent = '';
    cap('Tickets add up to lines. Lines to outcomes. Outcomes to bigger ones. Without limit.');
    for (var i = 0; i < 4; i++) addSq();
  }

  async function story(first) {
    var T1 = firstTicket, s1 = 2.0 * Fr, row = 1.15 * Fr, rs = 1.15 * Fc, ss = 1.0 * Fc;
    // 1. TICKET
    if (!first || !T1) { showTicketFrame(); T1 = firstTicket; T1.n.setState('n'); await A(go(T1, { o: 0, cy: cy + 24, s: s1 * .92 }, 0)); await A(go(T1, { o: 1, cy: cy, s: s1 }, 600)); }
    setRail(0); cap('One small piece of work.');
    setLabel('Ticket', 'one piece of work', cy - 52 * 2.0 * Fr, false);
    await A(sleep(500)); T1.n.setState('r'); await A(sleep(1500)); T1.n.setState('d'); await A(sleep(900));
    addSq();
    // 2. DONE WHEN: two more tickets, then the fold into one line
    setRail(1); cap('Pieces add up to a line: what done means.');
    var gap = 262 * Fr, ry = cy - 52 * Fr;
    var T2 = mk(ticket('Write the store text', 'n'), cx, ry + 24, row, 0), T3 = mk(ticket('Take the screenshots', 'n'), cx + gap, ry + 24, row, 0);
    await A(Promise.all([go(T1, { cx: cx - gap, cy: ry, s: row }, 600), go(T2, { cx: cx, cy: ry, o: 1 }, 500, 150), go(T3, { cx: cx + gap, cy: ry, o: 1 }, 500, 300)]));
    setLabel('Done when', 'what finished means', ry - 60 * Fr, false);
    T2.n.setState('r'); T3.n.setState('r'); await A(sleep(650)); T2.n.setState('d'); await A(sleep(350)); T3.n.setState('d'); await A(sleep(500));
    var L1 = mk(lineCard('The store page is ready for Apple'), cx, cy + 96 * Fc, rs, 0);
    await A(go(L1, { o: 1 }, 350));
    var cells = cellsOf(L1).map(centreOf), cw = cells[0].w;
    await A(Promise.all([T1, T2, T3].map(function (t, i) { return go(t, { cx: cells[i].x, cy: cells[i].y, s: cw / 212 }, 700, i * 110); })));
    [T1, T2, T3].forEach(rm);
    L1.n.setLine(0, { text: 'The store page is ready for Apple', met: false, tickets: ['d', 'd', 'd'] });
    await A(sleep(350)); L1.n.setLine(0, { text: 'The store page is ready for Apple', met: true, tickets: ['d', 'd', 'd'] });
    addSq(); await A(sleep(500));
    await A(go(L1, { cy: cy, s: rs }, 500)); await A(sleep(500));
    // 3. OUTCOME: two more lines pass, three lines fold into one outcome card
    setRail(2); cap('Lines add up to an outcome.');
    var pitch = 78 * Fc, slot = [cy - pitch, cy, cy + pitch];
    var L2 = mk(lineCard('The game plays start to end'), cx, slot[1] + 20, ss, 0), L3 = mk(lineCard('Twenty players finished level one'), cx, slot[2] + 20, ss, 0);
    await A(Promise.all([go(L1, { cy: slot[0], s: ss }, 600), go(L2, { cy: slot[1], o: 1 }, 500, 200), go(L3, { cy: slot[2], o: 1 }, 500, 400)]));
    setLabel('Done when', 'three lines, each passed', slot[0] - 36 * Fc, false);
    await A(sleep(350)); L2.n.setLine(0, LINE('The game plays start to end', 'met')); await A(sleep(350)); L3.n.setLine(0, LINE('Twenty players finished level one', 'met')); await A(sleep(600));
    var O = mk(U.outcomeNode({ id: 'OF-12', title: 'The game is live on the App Store', open: true, lines: [LINE('The game plays start to end', 'met'), LINE('The store page is ready for Apple', 'met'), LINE('Twenty players finished level one', 'met')] }), cx, cy, ss, 0);
    await A(Promise.all([go(O, { o: 1 }, 600), go(L1, { cy: cy, s: .94 * Fc, o: 0 }, 600), go(L2, { cy: cy, s: .94 * Fc, o: 0 }, 600), go(L3, { cy: cy, s: .94 * Fc, o: 0 }, 600)]));
    [L1, L2, L3].forEach(rm); addSq();
    setLabel('Outcome', 'a goal, met', topOf(O), false);
    O.n.setBadge('review'); await A(sleep(1000)); O.n.setBadge(null); O.n.setReached(true); O.n.setOpen(false); await A(sleep(700));
    // 4. COMPOUND OUTCOME
    setRail(3); cap('Outcomes add up to a bigger one.');
    var p4 = 112 * Fc, sl = [cy - p4, cy, cy + p4];
    var O2 = mk(U.outcomeNode({ id: 'OF-13', title: 'Live on Google Play' }), cx, sl[1] + 20, ss, 0), O3 = mk(U.outcomeNode({ id: 'OF-14', title: 'A website that sells it' }), cx, sl[2] + 20, ss, 0);
    await A(Promise.all([go(O, { cy: sl[0] }, 600), go(O2, { cy: sl[1], o: 1 }, 500, 200), go(O3, { cy: sl[2], o: 1 }, 500, 400)]));
    setLabel('Outcomes', 'three goals, met', sl[0] - 44 * Fc, false);
    await A(sleep(300)); O2.n.setReached(true); await A(sleep(350)); O3.n.setReached(true); await A(sleep(650));
    var C = mk(compound(TITLES[4], ['The game is live on the App Store', 'Live on Google Play', 'A website that sells it']), cx, cy, rs, 0);
    await A(Promise.all([go(C, { o: 1 }, 650), go(O, { cy: cy, s: .94 * Fc, o: 0 }, 650), go(O2, { cy: cy, s: .94 * Fc, o: 0 }, 650), go(O3, { cy: cy, s: .94 * Fc, o: 0 }, 650)]));
    [O, O2, O3].forEach(rm); addSq();
    setLabel('Compound outcome', 'an outcome made of outcomes', topOf(C), false);
    await A(sleep(1300));
    // 5+. AGAIN, faster each time
    var DUR = { 5: 3000, 6: 2000, 7: 1400, 8: 1000, 9: 800 }, prevTitle = TITLES[4];
    var CAPS = { 5: 'That whole outcome is now one piece of a bigger one.', 6: 'And again.', 7: 'And again.', 8: 'It keeps adding up. There is no top.', 9: 'It keeps adding up. There is no top.' };
    for (var n = 5; n <= 9; n++) {
      var T = DUR[n], q = n === 5 ? 1 : 0.6;
      setRail(4, n); cap(CAPS[n]);
      var R = mk(reachedCard(prevTitle), cx, sl[0], ss, 0);
      await A(Promise.all([go(C, { cy: sl[0], s: .5 * Fc, o: 0 }, T * .2), go(R, { o: 1 }, T * .2)]));
      rm(C);
      var S2 = mk(reachedCard(SIBS[n][0], 'OF-' + (50 + n)), cx, sl[1] + 20, ss, 0), S3 = mk(reachedCard(SIBS[n][1], 'OF-' + (60 + n)), cx, sl[2] + 20, ss, 0);
      setLabel('Compound outcome', 'level ' + n, sl[0] - 44 * Fc, n <= 6 ? false : true);
      await A(Promise.all([go(S2, { cy: sl[1], o: 1 }, T * .2), go(S3, { cy: sl[2], o: 1 }, T * .2, T * .08)]));
      await A(sleep(T * .12));
      var kids = [prevTitle, SIBS[n][0], SIBS[n][1]], nt = TITLES[n];
      C = mk(compound(nt, kids, true), cx, cy, rs, 0);
      await A(Promise.all([go(C, { o: 1 }, T * .26), go(R, { cy: cy, s: .94 * Fc, o: 0 }, T * .26), go(S2, { cy: cy, s: .94 * Fc, o: 0 }, T * .26), go(S3, { cy: cy, s: .94 * Fc, o: 0 }, T * .26)]));
      [R, S2, S3].forEach(rm); addSq();
      setLabel('Compound outcome', 'level ' + n, topOf(C), n > 6);
      prevTitle = nt;
      await A(sleep(T * .12));
    }
    // 6. step back: the whole history is one square on one card
    setRail(4, 10); cap('It keeps adding up. There is no top.');
    var F = mk(U.outcomeNode({ id: 'OF-1', title: 'Whatever you dream next', open: true, lines: [{ text: 'Everything so far is one piece of it', tickets: ['o', 'd', 'd'] }] }), cx, cy, rs, 0);
    await A(go(F, { o: 1 }, 500));
    var fc = centreOf(cellsOf(F)[0]);
    setLabel('And again', 'no top', topOf(F), false);
    await A(go(C, { cx: fc.x, cy: fc.y, s: fc.w / 420, o: 1 }, 1000));
    F.n.setLine(0, { text: 'Everything so far is one piece of it', met: false, tickets: ['d', 'd', 'd'] }); rm(C);
    hist.style.transition = 'opacity .5s'; hist.style.opacity = 0;
    await A(sleep(2200));
    host.style.opacity = 0; lab.classList.remove('on'); await A(sleep(450));
  }

  async function loop() {
    var first = true;
    while (true) {
      myGen = gen;
      try { await story(first); } catch (e) { if (e !== STOP) { console.error(e); } return; }
      first = false; hist.style.opacity = 1; hist.style.transition = '';
      clearAll(); host.style.opacity = 1; firstTicket = null; size();
    }
  }

  // ---- start / stop with the screen -----------------------------------------------------------------------------------
  if (reduced) { showStill(); return; }
  showTicketFrame();
  new IntersectionObserver(function (es) {
    if (es[0].isIntersecting) { gen++; myGen = gen; setTimeout(function () { loop(); }, 400); }
    else { gen++; showTicketFrame(); }
  }, { threshold: 0.3 }).observe(root);
  var rz; addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(function () { gen++; size(); showTicketFrame(); setTimeout(function () { var r = root.getBoundingClientRect(); if (r.top < innerHeight && r.bottom > 0) { gen++; myGen = gen; loop(); } }, 100); }, 250); });
})();
