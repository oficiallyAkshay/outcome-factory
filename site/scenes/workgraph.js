// Work graph scene: one short graph, folded into a tile, chained long, wide, tall and deep, then growing every way at once.
// Built from the real app kit (window.AppUI). Loops only while on screen; one finished still under reduced motion.
(function () {
  'use strict';
  var root = document.querySelector('.workgraph');
  if (!root || !window.AppUI) return;
  var U = AppUI;
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var NS = 'http://www.w3.org/2000/svg';

  var G1 = [
    [['OF-21', 'Make the game fun', ['Strangers play it and ask for another go', 'Jump and fall feel right on a phone'], [3, 2]]],
    [['OF-22', 'Levels that get harder', ['Ten levels, each a little harder', 'No level is passed by luck'], [3, 2]], ['OF-23', 'Sound and music', ['Every jump and fall has a sound', 'The music loops with no gap'], [2, 2]]],
    [['OF-24', 'The playtest', ['Twenty people finish a level', 'What they say is written down'], [3, 2]]],
    [['OF-25', 'Fix what they found', ['Every crash they found is fixed', 'The fun parts stay as they were'], [2, 2]]]];
  var CW = 300, PITCH = 360, FH = 416, FW = 60 + 4 * CW + 3 * 60, IT = 56;
  var TW = 260, TH = 92, PX = 340, BX = 200, BY = 700;
  var CAP1 = 'One work graph: a short run of work, in order.';
  var CAP2 = 'Now each work graph is one tile.';
  var CAP3 = 'Long, wide, tall, deep. Chain them as far as the work goes.';

  var stage, cap, c;

  function build() {
    stage = el('div', 'wkstage appui'); cap = el('p', 'wkcap off');
    root.replaceChildren(stage, cap);
    var cv = U.canvas({ width: '100%', height: '100%' });
    stage.appendChild(cv.el);
    var tb = cv.toolbar({ title: 'The Climb', bits: ['work graphs chained: 1'], needs: 0 }); tb.setNeeds(0);
    stage.appendChild(el('div', 'wkvig'));
    cv.minimap(true);
    c = { cv: cv, tb: tb, tiles: [], n: 1 };
  }
  function count(n) { c.n = n; c.tb.setBits(['work graphs chained: ' + n]); }
  function setCap(t, instant) {
    if (instant) { cap.textContent = t; cap.classList.remove('off'); return Promise.resolve(); }
    cap.classList.add('off');
    return wait(420).then(function () { cap.textContent = t; cap.classList.remove('off'); });
  }
  function camFit(x0, x1, y0, y1, ms, kmax) {
    var W = stage.clientWidth, H = stage.clientHeight, top = 76;
    var k = Math.min(kmax || .9, (W - 60) / (x1 - x0), (H - top - 14) / (y1 - y0));
    camC((x0 + x1) / 2, (y0 + y1) / 2, k, ms);
    return k;
  }
  function camC(cx, cy, k, ms) {
    var W = stage.clientWidth, H = stage.clientHeight, top = 76;
    c.cv.setView({ x: W / 2 - cx * k, y: top + (H - top - 6) / 2 - cy * k, k: k }, ms || 0);
  }

  // ---- beat 1: one work graph, already built ----
  function showGraph() {
    var fr = el('div', 'wkframe'); fr.style.width = FW + 'px'; fr.style.height = FH + 'px';
    fr.appendChild(el('div', 'wkflab', 'Work graph 1 · The game works'));
    c.cv.add({ el: fr }, BX, BY);
    var cols = [], nodes = [], wires = [];
    G1.forEach(function (col, j) {
      cols[j] = [];
      col.forEach(function (d, i) {
        var lines = d[2].map(function (t, l) { var a = []; for (var k = 0; k < d[3][l]; k++) a.push({ state: 'todo', place: j + 1 }); return { text: t, tickets: a }; });
        var n = U.outcomeNode({ id: d[0], title: d[1], width: CW, lines: lines });
        c.cv.add(n, BX + 30 + j * PITCH, BY + (col.length === 1 ? IT + 90 : IT + i * 180));
        n.el.style.opacity = '0'; n.el.style.transition = 'opacity .6s';
        cols[j].push(n); nodes.push(n);
        if (j) cols[j - 1].forEach(function (p) { wires.push(c.cv.wire(p, n)); });
      });
    });
    requestAnimationFrame(function () { fr.classList.add('in'); nodes.forEach(function (n) { n.el.style.opacity = '1'; }); });
    c.cv.redraw();
    var t = { el: fr, x: BX, y: BY, portY: TH / 2, g1: { nodes: nodes, wires: wires } };
    return t;
  }

  // ---- tiles ----
  function squares(t) {
    var row = el('div', 'wkrow'); t.sq = [];
    for (var i = 0; i < 5; i++) { var s = el('i', 'wksq'); row.appendChild(s); t.sq.push(s); }
    t.el.appendChild(row);
    var ck = el('span', 'wkchk'); ck.appendChild(U.icon('check', 14)); t.el.appendChild(ck);
  }
  function setSt(t, st) {
    t.el.classList.remove('run', 'done');
    if (st) t.el.classList.add(st);
    t.sq.forEach(function (s, i) { s.className = 'wksq' + (st === 'done' ? ' d' : st === 'run' ? (i < 2 ? ' d' : i === 2 ? ' r' : '') : ''); });
  }
  function tile(x, y, title, num) {
    var e = el('div', 'wkframe wktile');
    var lab = el('div', 'wkflab' + (num ? ' num' : ''), title); e.appendChild(lab);
    var t = { el: e, x: x, y: y, portY: TH / 2 };
    squares(t); c.cv.add(t, x, y); c.tiles.push(t);
    requestAnimationFrame(function () { e.classList.add('in'); });
    return t;
  }
  function drawPath(p, ms) {
    var len = p.getTotalLength ? p.getTotalLength() : 300;
    p.style.transition = 'none'; p.style.setProperty('stroke-dasharray', len + ' ' + len, 'important'); p.style.setProperty('stroke-dashoffset', String(len), 'important');
    void p.getBoundingClientRect();
    p.style.transition = 'stroke-dashoffset ' + ms + 'ms cubic-bezier(.2,.75,.2,1)'; p.style.setProperty('stroke-dashoffset', '0', 'important');
    setTimeout(function () { p.style.removeProperty('stroke-dasharray'); p.style.removeProperty('stroke-dashoffset'); p.style.transition = ''; }, ms + 60);
  }
  // across: the app's own wire. down: the same curve turned a quarter, from the bottom of one tile to the top of the next.
  function link(a, b, ms, down) {
    var w;
    if (!down) { w = c.cv.wire(a, b); if (ms) w.draw(ms); return w; }
    var x1 = a.x + TW / 2, y1 = a.y + TH, x2 = b.x + TW / 2, y2 = b.y, k = Math.max(40, Math.abs(y2 - y1) / 2);
    var p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M' + x1 + ' ' + y1 + 'C' + x1 + ' ' + (y1 + k) + ' ' + x2 + ' ' + (y2 - k) + ' ' + x2 + ' ' + y2);
    p.setAttribute('stroke-width', 1.5); p.setAttribute('fill', 'none');
    c.cv.svg.appendChild(p); if (ms) drawPath(p, ms);
    return { el: p };
  }
  var lit = function (w) { w.el.classList.add('wkwire-done'); };
  function word(text, x, y) {
    var w = el('div', 'wkword', text); c.cv.add({ el: w }, x, y);
    requestAnimationFrame(function () { w.classList.add('on'); });
    return { off: function () { w.classList.remove('on'); } };
  }

  // the hidden inside of one tile: a square that is a whole chain of smaller tiles
  function addInside(t) {
    var inn = el('div', 'wkin'), big = el('div', 'wkbig');
    for (var i = 0; i < 5; i++) big.appendChild(el('i', i === 2 ? 'pick' : ''));
    inn.appendChild(big); inn.appendChild(el('div', 'wkstem'));
    var ch = el('div', 'wkchain');
    for (var m = 0; m < 4; m++) {
      if (m) ch.appendChild(el('span', 'wkjoin'));
      var mi = el('div', 'wkmini' + (m === 3 ? ' nest' : ''));
      for (var s = 0; s < (m === 3 ? 6 : 4); s++) mi.appendChild(el('i'));
      ch.appendChild(mi);
    }
    inn.appendChild(ch); t.el.appendChild(inn);
  }

  // ---- beat 4: growth every way at once ----
  var seed = 7;
  function rnd() { seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
  function growOne() {
    for (var tries = 0; tries < 40; tries++) {
      var p = c.tiles[Math.floor(rnd() * c.tiles.length)];
      var r = rnd(), dir = r < .3 ? 'r' : r < .55 ? 'l' : r < .78 ? 'd' : 'u';
      var x = p.x + (dir === 'r' ? PX : dir === 'l' ? -PX : 0), y = p.y + (dir === 'd' ? 150 : dir === 'u' ? -150 : 0);
      if (Math.abs(y - BY) > 600 || Math.abs(x - BX) > 2800) continue;
      var clash = c.tiles.some(function (q) { return Math.abs(q.x - x) < TW + 30 && Math.abs(q.y - y) < TH + 24; });
      if (clash) continue;
      var t = tile(x, y, 'Work graph ' + (c.tiles.length + 1), true);
      var w;
      if (dir === 'r') w = link(p, t); else if (dir === 'l') w = link(t, p); else if (dir === 'd') w = link(p, t, 0, true); else w = link(t, p, 0, true);
      lit(w);
      setSt(t, 'run');
      var k = c.tiles.length - 4; if (k >= 0) setSt(c.tiles[k], 'done');
      return t;
    }
    return null;
  }

  async function play(ok) {
    build(); seed = 7;
    camFit(BX - 20, BX + FW + 20, BY, BY + FH, 0, .8);
    await setCap(CAP1, true);
    var t1 = showGraph();
    await wait(3200); if (!ok()) return;

    // fold into one tile
    t1.g1.nodes.forEach(function (n) { n.el.style.opacity = '0'; });
    t1.g1.wires.forEach(function (w) { w.el.style.transition = 'opacity .4s'; w.el.style.opacity = '0'; });
    setCap(CAP2);
    await wait(450);
    t1.g1.nodes.forEach(function (n) { c.cv.nodes.splice(c.cv.nodes.indexOf(n), 1); n.el.parentNode.removeChild(n.el); });
    t1.g1.wires.forEach(function (w) { w.remove(); });
    t1.el.classList.add('wktile'); squares(t1); setSt(t1, 'run');
    t1.el.style.width = TW + 'px'; t1.el.style.height = TH + 'px';
    t1.el.querySelector('.wkflab').textContent = 'Work graph 1 · The game works';
    c.tiles.push(t1); count(1);
    camFit(BX - 20, BX + 300, BY - 40, BY + 140, 1100, .95);
    await wait(1500); if (!ok()) return;

    // LONG
    var w1 = word('LONG', BX + PX + TW / 2, BY - 44);
    var t2 = tile(BX + PX, BY, 'Work graph 2 · The store page'); setSt(t2, 'run'); lit(link(t1, t2, 700)); setSt(t1, 'done'); count(2);
    camFit(BX - 20, BX + PX + TW + 20, BY - 60, BY + 160, 900);
    await wait(1200); if (!ok()) return;
    var t3 = tile(BX + 2 * PX, BY, 'Work graph 3 · Launch day'); setSt(t3, 'run'); lit(link(t2, t3, 700)); setSt(t2, 'done'); count(3);
    camFit(BX - 20, BX + 2 * PX + TW + 20, BY - 60, BY + 160, 900);
    await wait(1300); if (!ok()) return; w1.off();

    // WIDE
    camFit(BX + PX - 20, BX + 4 * PX + TW + 20, BY - 150, BY + 240, 1100);
    await wait(600);
    var w2 = word('WIDE', BX + 3 * PX + TW / 2, BY - 140);
    var t4a = tile(BX + 3 * PX, BY - 75, 'Work graph 4 · Google Play'), t4b = tile(BX + 3 * PX, BY + 75, 'Work graph 4 · The website');
    setSt(t3, 'done'); setSt(t4a, 'run'); setSt(t4b, 'run'); lit(link(t3, t4a, 700)); lit(link(t3, t4b, 700)); count(5);
    await wait(1500); if (!ok()) return;
    var t5 = tile(BX + 4 * PX, BY, 'Work graph 5 · The second game'); addInside(t5);
    setSt(t4a, 'done'); setSt(t4b, 'done'); setSt(t5, 'run'); lit(link(t4a, t5, 700)); lit(link(t4b, t5, 700)); count(6);
    await wait(1300); if (!ok()) return; w2.off();

    // TALL
    camFit(BX - 20, BX + 2 * PX + TW + 40, BY - 60, BY + 570, 1100);
    await wait(500);
    var w3 = word('TALL', BX + PX - 52, BY + 250); w3.el = null;
    var prev = t2;
    for (var i = 1; i <= 3; i++) {
      var tt = tile(BX + PX, BY + 150 * i, 'Work graph ' + (5 + i) + [' · Press kit', ' · Support pages', ' · Newsletter'][i - 1]);
      setSt(tt, 'run'); lit(link(prev, tt, 450, true)); if (i > 1) setSt(prev, 'done'); prev = tt; count(6 + i);
      await wait(520); if (!ok()) return;
    }
    await wait(500); w3.off();

    // DEEP
    camFit(BX + 3 * PX - 40, BX + 4 * PX + 600, BY - 110, BY + 290, 1100, .9);
    await wait(700);
    var w4 = word('DEEP', BX + 4 * PX + TW / 2, BY - 40);
    t5.el.classList.add('open');
    await wait(2400); if (!ok()) return;
    t5.el.classList.remove('open'); w4.off();
    await wait(1100); if (!ok()) return;

    // growth in every direction, faster, camera pulling back
    await setCap(CAP3);
    stage.classList.add('far');
    var k0 = .9, k1 = .3, T = 8500, t0 = performance.now(), cc = c, target;
    var cx0 = BX + 3 * PX + 200, cy0 = BY + 100, cx1 = BX + 800, cy1 = BY + 120;
    await new Promise(function (resolve) {
      (function frame(now) {
        if (!ok() || cc !== c) return resolve();
        var p = Math.min(1, (now - t0) / T), e = 1 - Math.pow(1 - p, 2);
        camC(cx0 + (cx1 - cx0) * e, cy0 + (cy1 - cy0) * e, k0 * Math.pow(k1 / k0, e), 0);
        target = Math.round(9 + 151 * Math.pow(p, 1.9));
        var guard = 0; while (c.tiles.length < Math.min(150, 9 + 141 * Math.pow(p, 1.9)) && guard++ < 6) if (!growOne()) break;
        count(target);
        if (p < 1) requestAnimationFrame(frame); else resolve();
      })(t0);
    });
    if (!ok()) return;
    count(160);
    await wait(4200);
    cap.classList.add('off'); await wait(700);
  }

  function still() {
    build(); stage.classList.add('wk-still', 'far');
    var t1 = tile(BX, BY, 'Work graph 1 · The game works'); var t2 = tile(BX + PX, BY, 'Work graph 2 · The store page'), t3 = tile(BX + 2 * PX, BY, 'Work graph 3 · Launch day');
    var t4a = tile(BX + 3 * PX, BY - 75, 'Work graph 4 · Google Play'), t4b = tile(BX + 3 * PX, BY + 75, 'Work graph 4 · The website'), t5 = tile(BX + 4 * PX, BY, 'Work graph 5 · The second game');
    [[t1, t2], [t2, t3], [t3, t4a], [t3, t4b], [t4a, t5], [t4b, t5]].forEach(function (p) { lit(link(p[0], p[1])); });
    var prev = t2; for (var i = 1; i <= 3; i++) { var tt = tile(BX + PX, BY + 150 * i, 'Work graph ' + (5 + i)); lit(link(prev, tt, 0, true)); prev = tt; }
    c.tiles.forEach(function (t) { setSt(t, 'done'); });
    var g = 0; while (c.tiles.length < 110 && g++ < 3000) growOne();
    c.tiles.slice(-4).forEach(function (t) { setSt(t, 'run'); });
    camC(BX + 800, BY + 120, .3, 0); count(160); setCap(CAP3, true);
  }

  if (reduced) { still(); return; }
  build(); camFit(BX - 20, BX + FW + 20, BY, BY + FH, 0, .8);
  var gen = 0, live = false;
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) {
      live = true; var g = ++gen;
      (async function () { while (live && g === gen) await play(function () { return live && g === gen; }); })();
    } else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
