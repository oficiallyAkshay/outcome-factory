/* Hero scene: one continuous pull-back on the app's real graph canvas (AppUI). Prefix cp. */
(function () {
  'use strict';
  var root = document.querySelector('.compound');
  if (!root || !window.AppUI) return;
  var U = AppUI, stageEl = root.querySelector('.cp-stage'), capEl = root.querySelector('.cp-cap');
  var railLi = [].slice.call(root.querySelectorAll('.cp-rail li')), counter = railLi[4].querySelector('small');
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var STILL = 'Tickets add up to lines. Lines to outcomes. Outcomes to bigger ones. Without limit.';

  var cv = U.canvas({ view: { x: 0, y: 0, k: 1 } });
  stageEl.appendChild(cv.el);
  var world = cv.world;
  var TITLES = { 5: 'The studio pays for itself', 6: 'Five games in five years', 7: "A life's work", 8: 'Whatever you dream next' };
  var LINES = ['Every part is done', 'It pays its own way', 'It runs without you'];

  // ---- world (the cluster), natural px --------------------------------------------------------------------------------
  var O1 = U.outcomeNode({ id: 'OF-12', title: 'The game is live on the App Store', open: true, width: 420,
    lines: [{ text: 'The game plays start to end' }, { text: 'The store page is ready for Apple', tickets: ['r', 'r', 'r'] }, { text: 'Twenty players finished level one' }] });
  var O2 = U.outcomeNode({ id: 'OF-13', title: 'The game is live on Google Play', lines: [{ text: 'It plays on phones' }], tickets: ['o', 'o'] });
  var O3 = U.outcomeNode({ id: 'OF-14', title: 'A website that sells the game', lines: [{ text: 'The page loads fast' }], tickets: ['o', 'o'] });
  function kids() { return [{ id: 'OF-12', title: 'The game is live on the App Store' }, { id: 'OF-13', title: 'The game is live on Google Play' }, { id: 'OF-14', title: 'A website that sells the game' }]; }
  var C = U.outcomeNode({ id: 'OF-11', title: 'The game is out everywhere', kids: kids() });
  var tk = U.ticketCard({ id: 'OF-120', title: 'Draw the app icon', state: 'r', width: 212 });
  cv.add(C, 0, 150); cv.add(O1, 520, 0); cv.add(O2, 520, 130); cv.add(O3, 520, 250);
  var w1 = cv.wire(C, O1), w2 = cv.wire(C, O2), w3 = cv.wire(C, O3);
  var tkEl = tk.el; tkEl.classList.add('cp-tk'); world.appendChild(tkEl);

  // tile layer for the endless zoom: a pool of three cards + the compound card
  var layer = document.createElement('div'); layer.className = 'cp-layer appui'; stageEl.appendChild(layer);
  function mkTile(title, k) {
    var n = k ? U.outcomeNode({ id: 'OF-11', title: title, kids: kids() }) : U.outcomeNode({ id: 'OF-90', title: title, open: true, lines: [{ text: LINES[0] }, { text: LINES[1], tickets: ['d', 'd', 'd'] }, { text: LINES[2] }].map(function (l, i) { return Object.assign({ met: true }, l); }) });
    n.el.classList.add('cp-tile'); layer.appendChild(n.el); n.el.style.display = 'none'; return n;
  }
  var tiles = { c: mkTile('The game is out everywhere', true), p: [mkTile('', 0), mkTile('', 0), mkTile('', 0)] };
  var tileLevel = [null, null, null];
  var TW = 420, hC, hT, slotT, cT;
  function rel(a, b) { var A = a.getBoundingClientRect(), B = b.getBoundingClientRect(); return { x: A.left - B.left, y: A.top - B.top, w: A.width, h: A.height }; }
  function measure() {
    // measure at natural scale: tiles are display:none/transform-free only when shown; show one temporarily
    var t = tiles.p[0]; t.el.style.display = ''; t.el.style.transform = 'none'; tiles.c.el.style.display = ''; tiles.c.el.style.transform = 'none';
    t.setTitle(TITLES[5]);
    hT = t.el.offsetHeight; hC = tiles.c.el.offsetHeight;
    var rows = t.el.querySelectorAll('.oc-row'), cells = rows[1] ? rows[1].querySelectorAll('.oc-tk') : [];
    var cell = cells[2] || cells[0]; var r = rel(cell, t.el); slotT = { x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w };
    t.el.style.display = 'none'; tiles.c.el.style.display = 'none';
    cT = { x: TW / 2, y: hT / 2 };
  }
  var m = {};
  function measureWorld() {
    var el = O1.el, rows = el.querySelectorAll('.oc-row'), cells = rows[1].querySelectorAll('.oc-tk');
    var o = { x: 520, y: 0 }, r0 = rel(cells[0], el), rr = rel(rows[1], el);
    m.slot = { x: o.x + r0.x + r0.w / 2, y: o.y + r0.y + r0.h / 2, w: r0.w };
    m.line = { x: o.x + rr.x + rr.w / 2, y: o.y + rr.y + rr.h / 2 };
    m.o1 = { x: o.x + el.offsetWidth / 2, y: o.y + el.offsetHeight / 2 };
    m.cluster = { x: 470, y: 185 };
    m.cc = { x: 210, y: 150 + C.el.offsetHeight / 2 };
    var th = tkEl.offsetHeight, rho = m.slot.w / 212; m.rho = rho;
    tkEl.style.left = (m.slot.x - rho * 106) + 'px'; tkEl.style.top = (m.slot.y - rho * th / 2) + 'px'; tkEl.style.transform = 'scale(' + rho + ')';
  }
  measure(); measureWorld();
  var R = (slotT.w || 18) / TW;

  // ---- camera ----------------------------------------------------------------------------------------------------------
  var KF = [null, null, null, null, null];
  function buildKF() { KF = [{ c: m.slot, k: 29 }, { c: m.line, k: 2.4 }, { c: m.o1, k: 1.5 }, { c: m.cluster, k: 1.05 }, { c: m.cc, k: 1 }]; }
  buildKF();
  var W = 0, H = 0;
  function size() { W = stageEl.clientWidth; H = stageEl.clientHeight; }
  size(); addEventListener('resize', size);
  function view(S) {
    var i = Math.min(3, Math.floor(S)), e = S - i, a = KF[i], b = KF[i + 1];
    var k = Math.exp(Math.log(a.k) + (Math.log(b.k) - Math.log(a.k)) * e);
    var f = Math.abs(1 / a.k - 1 / b.k) < 1e-6 ? e : (1 / k - 1 / a.k) / (1 / b.k - 1 / a.k);
    return { k: k, x: a.c.x + (b.c.x - a.c.x) * f, y: a.c.y + (b.c.y - a.c.y) * f };
  }
  function setBg(g, px, py) {
    while (g < 14) g *= 2; while (g > 30) g /= 2;
    cv.box.style.backgroundSize = g + 'px ' + g + 'px'; cv.box.style.backgroundPosition = px + 'px ' + py + 'px';
  }
  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  function frame(S) {
    var fr = S >= 4;
    world.parentNode.style.visibility = fr ? 'hidden' : '';
    layer.style.display = fr ? '' : 'none';
    if (!fr) {
      var v = view(S);
      var tx = W / 2 - v.x * v.k, ty = H / 2 - v.y * v.k;
      world.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + v.k + ')';
      setBg(18 * v.k, tx, ty);
      var kf = clamp((S - 3) * 2, 0, 1);
      var ko = (1 - kf) * (clusterIn ? 1 : 0);
      [O1, O2, O3].forEach(function (n) { n.el.style.opacity = n === O1 ? 1 - kf : ko; });
      cv.svg.style.opacity = ko;
      tkEl.style.opacity = clamp((v.k - 3) / 5, 0, 1);
      C.el.style.opacity = clusterIn ? 1 : 0;
      return;
    }
    var f = S - 4, n = Math.floor(f), u = f - n;
    var cn = n === 0 ? { x: TW / 2, y: hC / 2 } : cT;
    var ps = { x: (slotT.x - R * cn.x) / (1 - R), y: (slotT.y - R * cn.y) / (1 - R) };
    var P = { x: W / 2 - (cn.x - ps.x), y: H / 2 - (cn.y - ps.y) };
    var sc = [Math.pow(R, u), Math.pow(R, u - 1)];
    setBg(18 * sc[0], P.x - ps.x * sc[0], P.y - ps.y * sc[0]);
    for (var q = 0; q < 2; q++) {
      var j = n + q, el;
      if (j === 0) el = tiles.c; else {
        var idx = j % 3; el = tiles.p[idx];
        if (tileLevel[idx] !== j) { tileLevel[idx] = j; el.setTitle(TITLES[4 + j] || TITLES[5 + ((j - 1) % 4)]); }
      }
      var c = j === 0 ? { x: TW / 2, y: hC / 2 } : cT, s = sc[q];
      var X = P.x + s * (c.x - ps.x) - s * c.x, Y = P.y + s * (c.y - ps.y) - s * c.y;
      el.el.style.display = ''; el.el.style.transform = 'translate(' + X + 'px,' + Y + 'px) scale(' + s + ')';
      el.el.style.opacity = q === 0 ? clamp((s - 0.045) / 0.07, 0, 1) : clamp((3.2 - s) / 1.4, 0, 1);
      el.el.style.zIndex = q === 0 ? 2 : 1;
    }
    // hide pool tiles not in use
    tiles.p.forEach(function (t, i) { var used = [n, n + 1].some(function (j) { return j > 0 && j % 3 === i; }); if (!used) t.el.style.display = 'none'; });
    if (n + 1 > 0 && n > 0) {} 
    if (n > 0) tiles.c.el.style.display = 'none';
  }

  // ---- story state (a pure function of the clock) ---------------------------------------------------------------------
  var clusterIn = false, cache = {};
  function once(key, val, fn) { if (cache[key] !== val) { cache[key] = val; fn(val); } }
  function state(T, fin) {
    var F = fin || (T >= 15.35);
    var tkd = fin || (T >= 1.45 && T < 15.35), allD = fin || (T >= 2.6 && T < 15.35), l1 = fin || (T >= 2.95 && T < 15.35);
    var l0 = fin || (T >= 3.9 && T < 15.35), l2 = fin || (T >= 4.2 && T < 15.35), rev = !fin && T >= 4.5 && T < 15.35, reach = fin || (T >= 5.1 && T < 15.35);
    var cl = fin || (T >= 5.3 && T < 15.35);
    if (T >= 15.35 && !fin) { tkd = allD = l1 = l0 = l2 = rev = reach = cl = false; }
    once('tk', tkd, function (d) { tk.setState(d ? 'd' : 'r'); });
    var key = [allD, l1, l0, l2, rev, reach].join();
    once('o1', key, function () {
      O1.setLine(0, l0 ? 'met' : 'none'); O1.setLine(1, { text: 'The store page is ready for Apple', met: l1, tickets: allD ? ['d', 'd', 'd'] : ['r', 'r', 'r'] });
      O1.setLine(2, l2 ? 'met' : 'none');
      O1.setBadge(rev ? 'review' : null); O1.setReached(reach); O1.setOpen(!reach);
    });
    if (cl && !clusterIn) { clusterIn = true; [w1, w2, w3].forEach(function (w, i) { setTimeout(function () { w.draw(700); }, i * 140); }); }
    if (!cl) clusterIn = false;
  }

  // ---- rail and caption ------------------------------------------------------------------------------------------------
  var CAPS = ['One small piece of work.', 'Pieces add up to a line: what done means.', 'Lines add up to an outcome.', 'Outcomes add up to a bigger one.', 'It keeps adding up. There is no top.'];
  function chrome(S, diving) {
    var i = S < 0.6 ? 0 : S < 1.6 ? 1 : S < 2.6 ? 2 : S < 3.7 ? 3 : 4;
    railLi.forEach(function (li, j) { li.classList.toggle('on', j === i); li.classList.toggle('lit', j < i); });
    if (capEl.textContent !== CAPS[i]) capEl.textContent = CAPS[i];
    counter.textContent = i === 4 && !diving ? 'Level ' + Math.round(S) : '';
  }
  function stillChrome() {
    railLi.forEach(function (li) { li.classList.add('lit'); li.classList.remove('on'); }); railLi[3].classList.add('on'); capEl.textContent = STILL; counter.textContent = '';
  }

  // ---- timeline --------------------------------------------------------------------------------------------------------
  var TL = [[0, 0], [1.9, 0], [2.9, 1], [3.4, 1], [4.3, 2], [4.9, 2], [5.9, 3], [6.8, 3], [7.6, 4], [9.0, 5], [9.3, 5], [10.7, 6], [11.0, 6], [12.4, 7], [12.7, 7], [14.1, 8], [15.3, 8], [16.3, 0]];
  var LOOP = 16.3, PRE = 0.9;
  var cub = function (x) { return x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  var sm = function (x) { return x * x * (3 - 2 * x); };
  function Sat(T) {
    for (var i = 0; i < TL.length - 1; i++) {
      var a = TL[i], b = TL[i + 1];
      if (T <= b[0]) {
        var u = (T - a[0]) / (b[0] - a[0]);
        var e = a[1] >= 4 && b[1] >= 5 ? 0.35 * u + 0.65 * sm(u) : cub(u);
        return a[1] + (b[1] - a[1]) * e;
      }
    }
    return 0;
  }
  var raf = 0, live = false, t0 = 0;
  function tick(now) {
    if (!live) return;
    var tt = (now - t0) / 1000, S, T, fin = false, dive;
    if (tt < PRE) { S = 3 * (1 - cub(tt / PRE)); T = 0; fin = tt < 0.35; dive = false; if (tt < 0.35) { S = 3; } }
    else { T = (tt - PRE) % LOOP; S = Sat(T); dive = T > 15.3; }
    state(T, fin); frame(S); chrome(S, dive);
    if (tt >= PRE && tt - PRE >= LOOP) { t0 = now - PRE * 1000; }
    raf = requestAnimationFrame(tick);
  }
  function still() { state(0, true); frame(3); stillChrome(); }
  still();
  if (!reduced) {
    new IntersectionObserver(function (es) {
      var on = es[0].isIntersecting;
      if (on && !live) { live = true; cache = {}; t0 = performance.now(); raf = requestAnimationFrame(tick); }
      else if (!on && live) { live = false; cancelAnimationFrame(raf); still(); }
    }, { threshold: 0.3 }).observe(root);
  }
})();
