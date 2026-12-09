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
  function tf(o) { return 'translate(' + o.cx + 'px,' + o.cy + 'px) scale(' + o.sx + ',' + o.sy + ') translate(-50%,-50%)'; }
  function mk(node, x, y, s, o, behind) {
    var d = document.createElement('div'); d.className = 'cp-it';
    d.appendChild(node.el);
    if (behind) host.insertBefore(d, behind.d); else host.appendChild(d);
    var it = { d: d, n: node, cx: x, cy: y, sx: s, sy: s, o: o };
    it.w = d.offsetWidth; it.h = d.offsetHeight; d.style.transform = tf(it); d.style.opacity = o; return it;
  }
  function go(it, t, ms, delay, opt) {
    opt = opt || {}; it.h = it.d.offsetHeight;
    var from = { cx: it.cx, cy: it.cy, sx: it.sx, sy: it.sy, o: it.o }; for (var k in (opt.from || {})) from[k] = opt.from[k];
    for (var j in t) { if (j === 's') { it.sx = it.sy = t.s; } else it[j] = t[j]; }
    it.d.style.transform = tf(it); it.d.style.opacity = it.o;
    if (reduced || !ms) return Promise.resolve();
    var kf = [{ transform: tf(from), opacity: from.o }];
    if (opt.fade) kf.push({ opacity: it.o, offset: opt.fade });
    kf.push({ transform: tf(it), opacity: it.o });
    return it.d.animate(kf, { duration: ms, easing: EASE, delay: delay || 0, fill: 'backwards' }).finished.catch(function () {});
  }
  function rm(it) { if (it && it.d.parentNode) it.d.parentNode.removeChild(it.d); }
  function rectOf(e) { var a = e.getBoundingClientRect(), b = stage.getBoundingClientRect(); return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height, cx: a.left - b.left + a.width / 2, cy: a.top - b.top + a.height / 2 }; }
  function bbox(list) {
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    list.forEach(function (r) { x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h); });
    return { w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }
  function cellsOf(it) { return [].slice.call(it.d.querySelectorAll('.oc-row .oc-tk')); }
  function topOf(it) { return it.cy - it.h * it.sy / 2; }
  // The frame of a new card grows out of the box its parts make together, then the parts travel into it.
  function grow(T, srcs, ms) {
    var bb = bbox(srcs.map(function (s) { return rectOf(s.d); }));
    return go(T, { o: 1 }, ms, 0, { from: { cx: bb.cx, cy: bb.cy, sx: bb.w / T.w, sy: bb.h / T.h, o: 0 }, fade: .3 });
  }
  // One thing becomes a part of the next: same element, moved and squeezed onto the part's box; the part shows as it lands.
  function fold(src, part, uni, ms, delay) {
    var r = rectOf(part); src.h = src.d.offsetHeight;
    var sx = r.w / src.w, sy = uni ? sx : r.h / src.h;
    return go(src, { cx: r.cx, cy: r.cy, sx: sx, sy: sy }, ms, delay);
  }
  function land(T, srcs) { T.d.classList.remove('cp-hp', 'cp-hpc'); return Promise.all(srcs.map(function (s) { return go(s, { o: 0 }, 220); })).then(function () { srcs.forEach(rm); }); }
  // Height change of a card that stays one card (a card closing, a card reaching).
  function reshape(it, fn, ms) {
    var h0 = it.d.offsetHeight; fn(); var h1 = it.d.offsetHeight; it.h = h1;
    if (reduced || h0 === h1) return Promise.resolve();
    it.d.style.overflow = 'hidden';
    return it.d.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: ms, easing: EASE }).finished.catch(function () {}).then(function () { it.d.style.overflow = ''; });
  }
  function closeCard(it, ms) {
    var h0 = it.d.offsetHeight; it.d.classList.add('cp-clip'); var h1 = it.d.offsetHeight; it.d.classList.remove('cp-clip'); it.h = h1;
    if (reduced) { it.d.classList.add('cp-clip'); return Promise.resolve(); }
    it.d.style.overflow = 'hidden';
    var a = it.d.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: ms, easing: EASE, fill: 'forwards' });
    return a.finished.catch(function () {}).then(function () { it.d.classList.add('cp-clip'); it.d.style.overflow = ''; a.cancel(); });
  }
  function deco(n, mode) {
    var oc = n.oc;
    function run() {
      if (mode === 'row') oc.querySelectorAll('.oc-row .lb').forEach(function (lb) { if (!lb.querySelector('.cp-tag')) { var t = document.createElement('b'); t.className = 'cp-tag'; t.textContent = 'Done when'; lb.insertBefore(t, lb.firstChild); } });
      else { var card = oc.querySelector('.oc-card'), rows = card && card.querySelector('.oc-rows'); if (rows && !oc.classList.contains('done') && !card.querySelector('.cp-dw')) { var h = document.createElement('div'); h.className = 'cp-dw'; h.textContent = 'Done when'; card.insertBefore(h, rows); } }
    }
    new MutationObserver(run).observe(oc, { childList: true }); run(); return n;
  }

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
  var TITLES = { 4: 'The game is out everywhere', 5: 'The studio pays for itself', 6: 'Five games in five years', 7: "A life's work" };
  var SIBS = { 5: ['A second game is out', 'A third game is out'], 6: ['Games four and five are out', 'A fan community runs itself'], 7: ['A craft you can teach', 'A name people trust'] };
  function compound(title, kids, holds) { return U.outcomeNode({ id: 'OF-11', title: title, kids: kids.map(function (t, i) { return { id: 'OF-' + (30 + i), title: t, holds: !!holds && i === 0 }; }) }); }
  function reachedCard(title, id) { var n = U.outcomeNode({ id: id || 'OF-13', title: title }); n.setReached(true); return n; }
  var LINE = function (t, st) { return { text: t, met: st === 'met', tickets: st === 'met' ? ['d', 'd', 'd'] : ['o', 'o', 'o'] }; };
  var lineCard = function (t) { var n = U.outcomeNode({ id: 'OF-1', title: '', open: true, width: 520, lines: [LINE(t, 'todo')] }); n.el.classList.add('cp-line'); return deco(n, 'row'); };
  var ticket = function (t, st) { return U.ticketCard({ id: 'OF-' + (100 + Math.floor(Math.random() * 90)), title: t, state: st || 'n', width: 212 }); };
  var sleepA = function (ms) { return A(sleep(ms)); };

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
  function pop(it, y) { go(it, { cy: y + 18, s: it.sx * .93, o: 0 }, 0); return go(it, { cy: y, s: it.sx / .93, o: 1 }, 520); }

  async function story(first) {
    var T1 = firstTicket, s1 = 2.0 * Fr, row = 1.15 * Fr, rs = 1.15 * Fc, ss = 1.0 * Fc;
    // 1. TICKET
    if (!first || !T1) { showTicketFrame(); T1 = firstTicket; T1.n.setState('n'); go(T1, { o: 0, cy: cy + 24, s: s1 * .92 }, 0); await A(go(T1, { o: 1, cy: cy, s: s1 }, 700)); }
    setRail(0); cap('One small piece of work.');
    setLabel('Ticket', 'one piece of work', cy - 52 * s1, false);
    await sleepA(1500); T1.n.setState('r'); await sleepA(2000); T1.n.setState('d'); await sleepA(1400);
    addSq();
    // 2. DONE WHEN: two more tickets finish, then all three travel into the three squares of one line
    setRail(1); cap('Pieces add up to a line: what done means.');
    var gap = 262 * Fr, ry = cy - 60 * Fr;
    setLabel('Tickets', 'three pieces of work', ry - 60 * Fr, false);
    var T2 = mk(ticket('Write the store text', 'n'), cx, ry + 24, row, 0), T3 = mk(ticket('Take the screenshots', 'n'), cx + gap, ry + 24, row, 0);
    await A(Promise.all([go(T1, { cx: cx - gap, cy: ry, s: row }, 700), go(T2, { cx: cx, cy: ry, o: 1 }, 600, 200), go(T3, { cx: cx + gap, cy: ry, o: 1 }, 600, 400)]));
    await sleepA(500); T2.n.setState('r'); T3.n.setState('r'); await sleepA(1000); T2.n.setState('d'); await sleepA(500); T3.n.setState('d'); await sleepA(1100);
    var L1 = mk(lineCard('The store page is ready for Apple'), cx, cy + 100 * Fc, rs, 0, T1); L1.d.classList.add('cp-hpc');
    var cells = cellsOf(L1);
    setLabel('Done when', 'what finished means', ry - 60 * Fr, false);
    await A(Promise.all([grow(L1, [T1, T2, T3], 900)].concat([T1, T2, T3].map(function (t, i) { return fold(t, cells[i], true, 1000, i * 90); }))));
    L1.n.setLine(0, { text: 'The store page is ready for Apple', met: false, tickets: ['d', 'd', 'd'] });
    await A(land(L1, [T1, T2, T3]));
    await sleepA(500); L1.n.setLine(0, { text: 'The store page is ready for Apple', met: true, tickets: ['d', 'd', 'd'] });
    addSq(); setLabel('Done when', 'what finished means', topOf(L1), false);
    await A(go(L1, { cy: cy }, 700)); setLabel('Done when', 'what finished means', topOf(L1), false); await sleepA(1700);
    // 3. OUTCOME: two more lines pass, the three lines travel into the rows of one outcome card
    setRail(2); cap('Lines add up to an outcome.');
    var pitch = 82 * Fc, slot = [cy - pitch, cy, cy + pitch];
    var L2 = mk(lineCard('The game plays start to end'), cx, slot[1], ss, 0), L3 = mk(lineCard('Twenty players finished level one'), cx, slot[2], ss, 0);
    await A(Promise.all([go(L1, { cy: slot[0], s: ss }, 700), pop(L2, slot[1]), go(L3, { cy: slot[2] + 18, s: ss * .93, o: 0 }, 0)]));
    await A(pop(L3, slot[2]));
    setLabel('Done when', 'three lines', slot[0] - 38 * Fc, false);
    await sleepA(500); L2.n.setLine(0, LINE('The game plays start to end', 'todo').tickets ? { text: 'The game plays start to end', met: false, tickets: ['d', 'd', 'd'] } : 0); await sleepA(450); L2.n.setLine(0, LINE('The game plays start to end', 'met'));
    await sleepA(450); L3.n.setLine(0, { text: 'Twenty players finished level one', met: false, tickets: ['d', 'd', 'd'] }); await sleepA(450); L3.n.setLine(0, LINE('Twenty players finished level one', 'met')); await sleepA(1300);
    var O = mk(deco(U.outcomeNode({ id: 'OF-12', title: 'The game is live on the App Store', open: true, lines: [LINE('The game plays start to end', 'met'), LINE('The store page is ready for Apple', 'met'), LINE('Twenty players finished level one', 'met')] }), 'head'), cx, cy, ss, 0, L1);
    O.d.classList.add('cp-hp');
    var rows = [].slice.call(O.d.querySelectorAll('.oc-rows .oc-row'));
    setLabel('Outcome', 'a goal, met', topOf(O), false);
    await A(Promise.all([grow(O, [L1, L2, L3], 900), fold(L1, rows[1], false, 1000, 0), fold(L2, rows[0], false, 1000, 90), fold(L3, rows[2], false, 1000, 180)]));
    await A(land(O, [L1, L2, L3])); addSq();
    await sleepA(700); O.n.setBadge('review'); await sleepA(1300); await A(reshape(O, function () { O.n.setBadge(null); O.n.setReached(true); O.n.setOpen(false); }, 700));
    setLabel('Outcome', 'a goal, met', topOf(O), false); await sleepA(1700);
    // 4. COMPOUND OUTCOME: three outcome cards travel into the three rows of one compound card
    setRail(3); cap('Outcomes add up to a bigger one.');
    var p4 = 116 * Fc, sl = [cy - p4, cy, cy + p4];
    var O2 = mk(U.outcomeNode({ id: 'OF-13', title: 'Live on Google Play' }), cx, sl[1], ss, 0), O3 = mk(U.outcomeNode({ id: 'OF-14', title: 'A website that sells it' }), cx, sl[2], ss, 0);
    go(O3, { cy: sl[2] + 18, s: ss * .93 }, 0);
    await A(Promise.all([go(O, { cy: sl[0] }, 700), pop(O2, sl[1])])); await A(pop(O3, sl[2]));
    setLabel('Outcomes', 'three goals, met', sl[0] - 44 * Fc, false);
    await sleepA(400); await A(reshape(O2, function () { O2.n.setReached(true); }, 450)); await sleepA(250); await A(reshape(O3, function () { O3.n.setReached(true); }, 450)); await sleepA(900);
    var C = mk(compound(TITLES[4], ['The game is live on the App Store', 'Live on Google Play', 'A website that sells it']), cx, cy, rs, 0, O); C.d.classList.add('cp-hp');
    var kr = [].slice.call(C.d.querySelectorAll('.oc-kid'));
    setLabel('Compound outcome', 'an outcome made of outcomes', topOf(C), false);
    await A(Promise.all([grow(C, [O, O2, O3], 900), fold(O, kr[0], false, 1000, 0), fold(O2, kr[1], false, 1000, 90), fold(O3, kr[2], false, 1000, 180)]));
    await A(land(C, [O, O2, O3])); addSq();
    await sleepA(2000);
    // 5+. AGAIN: the whole card closes up and becomes one row of the next
    var DUR = { 5: 2600, 6: 2200, 7: 1800 }, prevTitle = TITLES[4];
    var CAPS = { 5: 'That whole outcome is now one piece of a bigger one.', 6: 'And again.', 7: 'It keeps adding up. There is no top.' };
    for (var n = 5; n <= 7; n++) {
      var T = DUR[n];
      setRail(4, n); cap(CAPS[n]);
      await A(Promise.all([closeCard(C, T * .2), go(C, { cy: sl[0], s: ss }, T * .24)]));
      var S2 = mk(reachedCard(SIBS[n][0], 'OF-' + (50 + n)), cx, sl[1], ss, 0), S3 = mk(reachedCard(SIBS[n][1], 'OF-' + (60 + n)), cx, sl[2], ss, 0);
      go(S3, { cy: sl[2] + 18, s: ss * .93 }, 0);
      setLabel('Compound outcome', 'level ' + n, sl[0] - 44 * Fc, false);
      await A(Promise.all([pop(S2, sl[1]), go(S3, { cy: sl[2], s: ss, o: 1 }, T * .2, T * .08)]));
      await sleepA(T * .16);
      var nt = TITLES[n], D = mk(compound(nt, [prevTitle, SIBS[n][0], SIBS[n][1]], true), cx, cy, rs, 0, C); D.d.classList.add('cp-hp');
      var kk = [].slice.call(D.d.querySelectorAll('.oc-kid'));
      setLabel('Compound outcome', 'level ' + n, topOf(D), false);
      var fm = Math.max(800, T * .36);
      await A(Promise.all([grow(D, [C, S2, S3], fm), fold(C, kk[0], false, fm, 0), fold(S2, kk[1], false, fm, 60), fold(S3, kk[2], false, fm, 120)]));
      await A(land(D, [C, S2, S3])); addSq();
      C = D; prevTitle = nt;
      await sleepA(T * .2);
    }
    // 6. step back: the whole history is one square on one card
    setRail(4, 8); cap('It keeps adding up. There is no top.');
    var F = mk(U.outcomeNode({ id: 'OF-1', title: 'Whatever you dream next', open: true, lines: [{ text: 'Everything so far is one piece of it', tickets: ['o', 'd', 'd'] }] }), cx, cy, rs, 0, C);
    F.d.classList.add('cp-hpc');
    var fcell = cellsOf(F)[0];
    setLabel('And again', 'no top', topOf(F), false);
    await A(Promise.all([grow(F, [C], 900), fold(C, fcell, true, 1100, 0)]));
    F.n.setLine(0, { text: 'Everything so far is one piece of it', met: false, tickets: ['d', 'd', 'd'] });
    await A(land(F, [C]));
    hist.style.transition = 'opacity .5s'; hist.style.opacity = 0;
    await sleepA(2400);
    host.style.opacity = 0; lab.classList.remove('on'); await sleepA(450);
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
