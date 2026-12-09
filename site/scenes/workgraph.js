// Work graph scene: one short graph runs to its end, hands off to the next, and graphs chain on without end.
// Built from the real app kit (window.AppUI). Loops only while on screen; one finished still under reduced motion.
(function () {
  'use strict';
  var root = document.querySelector('.workgraph');
  if (!root || !window.AppUI) return;
  var U = AppUI;
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  // Each graph: columns left to right; a column is nodes that run in parallel. Node: [id, title, [two lines], [tickets on each line]]
  var G = [
    { name: 'The game works', cols: [
      [['OF-21', 'Make the game fun', ['Strangers play it and ask for another go', 'Jump and fall feel right on a phone'], [3, 2]]],
      [['OF-22', 'Levels that get harder', ['Ten levels, each a little harder', 'No level is passed by luck'], [3, 2]], ['OF-23', 'Sound and music', ['Every jump and fall has a sound', 'The music loops with no gap'], [2, 2]]],
      [['OF-24', 'The playtest', ['Twenty people finish a level', 'What they say is written down'], [3, 2]]],
      [['OF-25', 'Fix what they found', ['Every crash they found is fixed', 'The fun parts stay as they were'], [2, 2]]]] },
    { name: 'The store page', cols: [
      [['OF-31', 'Screenshots and words', ['Five screenshots tell the story', 'The words say what it is'], [2, 2]]],
      [['OF-32', 'The trailer', ['A 30 second trailer, best moment first', 'It plays with the sound off'], [2, 2]], ['OF-33', 'Price and age rating', ['The price is set', 'The age rating is filled in'], [1, 2]]],
      [['OF-34', 'The page is ready', ['Every field is complete', 'It reads well on a phone'], [2, 2]]]] },
    { name: 'Launch day', cols: [
      [['OF-41', 'Send it to Apple', ['The build passes Apple’s checks', 'Apple has it for review'], [2, 2]]],
      [['OF-42', 'Apple approves it', ['Apple’s questions are answered', 'The game is approved'], [2, 2]]],
      [['OF-43', 'Tell everyone', ['The launch note reaches your list', 'The first posts are live'], [2, 2]]]] }
  ];
  var SIMPLE = ['Work graph 4 · Google Play', 'Work graph 5 · The second game', 'Work graph 6', 'Work graph 7'];
  var CW = 300, PITCH = 360, FH = 416, FGAP = 180, SW = 520;
  var CAP1 = 'One work graph. Small enough to get through in one sitting.';
  var CAP2 = 'When one ends, the next begins. You chained them once.';
  var CAP3 = 'Each one is short. The chain can be as long as the work.';

  var stage, cap, c;
  var tix = function (g) { var t = 0; g.cols.forEach(function (col) { col.forEach(function (n) { t += n[3][0] + n[3][1]; }); }); return t; };
  var fw = function (g) { return 60 + g.cols.length * CW + (g.cols.length - 1) * 60; };

  function build() {
    stage = el('div', 'wkstage appui');
    cap = el('p', 'wkcap off');
    root.replaceChildren(stage, cap);
    var cv = U.canvas({ width: '100%', height: '100%' });
    stage.appendChild(cv.el);
    var tb = cv.toolbar({ title: 'The Climb', bits: ['1 work graph chained'], needs: 0 }); tb.setNeeds(0);
    stage.appendChild(el('div', 'wkedge')); stage.appendChild(el('div', 'wkdots', '…'));
    cv.minimap(true);
    var chip = el('div', 'wkhand'); cv.add({ el: chip }, 0, 0);
    c = { cv: cv, tb: tb, frames: [], counts: { g: 1, t: 0 }, chip: chip, going: false };
  }
  function bits() {
    var b = [c.counts.g + (c.counts.g === 1 ? ' work graph' : ' work graphs chained'), c.counts.t + ' tickets'];
    if (c.going) b.push('still going');
    c.tb.setBits(b);
  }
  function setCap(t, instant) {
    if (instant) { cap.textContent = t; cap.classList.remove('off'); return Promise.resolve(); }
    cap.classList.add('off');
    return wait(450).then(function () { cap.textContent = t; cap.classList.remove('off'); });
  }
  function cam(x0, k, ms) {
    var H = stage.clientHeight, top = 84;
    var y = top + ((H - top - 18) - FH * k) / 2;
    c.cv.setView({ x: 24 - x0 * k, y: y, k: k }, ms || 0);
  }
  var kFor = function (wid) { return Math.min(.8, (stage.clientWidth - 48) / wid); };
  function anchor(x, y) { var a = el('div', 'wkanchor'); c.cv.add({ el: a, portY: 1 }, x, y); return { el: a, portY: 1 }; }
  var lit = function (w) { w.el.classList.add('wkwire-done'); };
  var IT = 56; // inner top inside a frame

  function makeFrame(gi, x, label, w) {
    var fr = el('div', 'wkframe'); fr.style.width = w + 'px'; fr.style.height = FH + 'px';
    fr.appendChild(el('div', 'wkflab', label));
    c.cv.add({ el: fr }, x, 0);
    var yc = IT + 110 - 1;
    var f = { el: fr, x: x, w: w, gi: gi, inA: anchor(x, yc), outA: anchor(x + w, yc), nodes: [], cols: [], wires: [] };
    c.frames[gi] = f; return f;
  }
  function placeTop(col, i) { return col.length === 1 ? IT + 90 : IT + i * 180; }

  // draw a real graph into its frame: nodes by column, wires between columns, then the steps nobody typed
  async function showGraph(gi, ok, quick) {
    var g = G[gi], x = gi === 0 ? 0 : c.frames[gi - 1].x + c.frames[gi - 1].w + FGAP;
    var f = makeFrame(gi, x, 'Work graph ' + (gi + 1) + ' · ' + g.name, fw(g));
    requestAnimationFrame(function () { f.el.classList.add('in'); });
    await wait(quick ? 0 : 700); if (!ok()) return f;
    g.cols.forEach(function (col, j) { f.cols[j] = []; });
    for (var j = 0; j < g.cols.length; j++) {
      g.cols[j].forEach(function (d, i) {
        var n = U.outcomeNode({ id: d[0], title: d[1], width: CW, lines: [] });
        n.col = j; n.flat = []; n.spec = d; n.el.style.opacity = '0'; n.el.style.transition = 'opacity .5s, left 0s, top 0s';
        c.cv.add(n, x + 30 + j * PITCH, placeTop(g.cols[j], i));
        f.cols[j].push(n); f.nodes.push(n);
        if (j) f.cols[j - 1].forEach(function (p) { var w = c.cv.wire(p, n); w.draw(quick ? 0 : 700); f.wires.push({ w: w, from: p, to: n }); });
        requestAnimationFrame(function () { n.el.style.opacity = '1'; });
      });
      await wait(quick ? 0 : 520); if (!ok()) return f;
    }
    await wait(quick ? 0 : 300);
    for (j = 0; j < f.nodes.length; j++) { var n2 = f.nodes[j]; n2.spec[2].forEach(function (t) { n2.addLine(t); }); if (!quick) await wait(110); }
    for (j = 0; j < f.nodes.length; j++) {
      var n3 = f.nodes[j];
      n3.spec[3].forEach(function (cnt, l) {
        var arr = []; for (var k = 0; k < cnt; k++) arr.push({ state: 'todo', place: n3.col + 1 });
        n3.setLine(l, arr); for (k = 0; k < cnt; k++) n3.flat.push([l, k]);
      });
      if (!quick) await wait(150);
    }
    var t0 = c.counts.t, add = tix(g), t1 = performance.now(), cc = c;
    (function step(now) { if (cc !== c) return; var p = Math.min(1, (now - t1) / 900); c.counts.t = Math.round(t0 + add * p); bits(); if (p < 1) requestAnimationFrame(step); })(t1);
    c.cv.redraw();
    return f;
  }

  async function runNode(n, ms, ok) {
    var cc = c, done = [0, 0];
    n.setStage('working'); n.setRunning(true);
    for (var s = 0; s < n.flat.length; s++) {
      var f = n.flat[s];
      n.setLineTicket(f[0], f[1], 'running'); c.cv.redraw();
      await wait(ms); if (!ok() || cc !== c) return;
      n.setLineTicket(f[0], f[1], 'done');
      if (++done[f[0]] === n.spec[3][f[0]]) n.setLine(f[0], { met: true });
    }
    n.setRunning(false); n.setStage('done'); n.setReached('Reached just now'); c.cv.redraw();
  }
  async function runGraph(f, ms, ok, skipFirstWake) {
    f.el.classList.add('run');
    for (var j = 0; j < f.cols.length; j++) {
      await Promise.all(f.cols[j].map(function (n) { return runNode(n, ms, ok); }));
      if (!ok()) return;
      f.wires.forEach(function (x) { if (x.from.col === j) lit(x.w); });
      await wait(450); if (!ok()) return;
    }
    f.el.classList.remove('run'); f.el.classList.add('done');
  }
  function chipAt(x, y, text, go) {
    c.chip.style.left = x + 'px'; c.chip.style.top = y + 'px'; c.chip.textContent = text;
    c.chip.classList.toggle('go', !!go); c.chip.classList.add('on');
  }

  // the hand-off: the last node's wire lights, crosses the gap, and the next graph's first node wakes
  async function handoff(gi, ok) {
    var prev = c.frames[gi - 1], last = prev.cols[prev.cols.length - 1][0];
    var yc = IT + 110 - 1, midx = prev.x + prev.w + FGAP / 2;
    var w1 = c.cv.wire(last, prev.outA); w1.draw(700);
    chipAt(midx, yc - 52, 'Graph ' + gi + ' is done', false);
    await wait(800); if (!ok()) return; lit(w1);
    var k = kFor(420 + FGAP + 100 + fw(G[gi]));
    cam(prev.x + prev.w - 420, k, 2400);
    var shown = showGraph(gi, ok, false);
    var nf = c.frames[gi];
    await wait(900); if (!ok()) return;
    nf = c.frames[gi];
    var w2 = c.cv.wire(prev.outA, nf.inA); w2.draw(1500);
    await wait(1600); if (!ok()) return; lit(w2);
    chipAt(midx, yc - 52, 'Graph ' + (gi + 1) + ' starts', true);
    nf = await shown; if (!ok()) return;
    await wait(500);
    var first = nf.cols[0][0];
    var w3 = c.cv.wire(nf.inA, first); w3.draw(600);
    await wait(650); lit(w3);
    c.counts.g = gi + 1; bits();
    c.chip.classList.remove('on');
    cam(nf.x, kFor(nf.w + 40), 1600);
    return nf;
  }

  function squares(f, n) {
    var box = el('div', 'wkcells'); f.sq = [];
    for (var i = 0; i < n; i++) { var s = el('i', 'wksq'); box.appendChild(s); f.sq.push(s); }
    f.el.appendChild(box);
  }
  function fillSq(f, state) { if (f.sq) f.sq.forEach(function (s, i) { s.style.transitionDelay = (i * 10) + 'ms'; s.className = 'wksq ' + state; }); }

  async function arrive(i, prev, ok) {
    var x = prev.x + prev.w + (i === 0 ? FGAP : 120);
    var f = makeFrame(4 + i, x, SIMPLE[i], SW); squares(f, 90); fillSq(f, '');
    var w = c.cv.wire(prev.outA, f.inA); w.draw(700);
    requestAnimationFrame(function () { f.el.classList.add('in', 'run'); });
    fillSq(prev, 'd'); prev.el.classList.remove('run'); prev.el.classList.add('done'); lit(w);
    c.counts.g++; var t0 = c.counts.t, t1 = performance.now(), cc = c, add = 40;
    (function step(now) { if (cc !== c) return; var p = Math.min(1, (now - t1) / 700); c.counts.t = Math.round(t0 + add * p); bits(); if (p < 1) requestAnimationFrame(step); })(t1);
    c.cv.redraw();
    return f;
  }

  async function play(ok) {
    build(); cam(0, kFor(fw(G[0]) + 20), 0);
    await setCap(CAP1, true); bits();
    await wait(300);
    var f1 = await showGraph(0, ok, false); if (!ok()) return;
    await wait(1200); if (!ok()) return;
    await runGraph(f1, 520, ok); if (!ok()) return;
    // chain
    await setCap(CAP2);
    var f2 = await handoff(1, ok); if (!ok()) return;
    await runGraph(f2, 430, ok); if (!ok()) return;
    var f3 = await handoff(2, ok); if (!ok()) return;
    await runGraph(f3, 430, ok); if (!ok()) return;
    f3.el.classList.add('done');
    // the long horizon
    await wait(500);
    await setCap(CAP3);
    var prev = f3, wTot = f3.x + f3.w;
    cam(0, (stage.clientWidth - 48) / (wTot + 60), 2200);
    await wait(2000); if (!ok()) return;
    c.going = true;
    for (var i = 0; i < SIMPLE.length; i++) {
      prev = await arrive(i, prev, ok);
      var span = prev.x + prev.w + (i < 3 ? 140 : -SW * .45);
      cam(0, (stage.clientWidth - 48) / span, 1100);
      if (i === 1) stage.classList.add('far');
      await wait(900); if (!ok()) return;
    }
    stage.classList.add('far');
    var t0 = c.counts.t, t1 = performance.now(), cc = c;
    (function step(now) { if (cc !== c) return; var p = Math.min(1, (now - t1) / 1200); c.counts.t = Math.round(t0 + (212 - t0) * p); bits(); if (p < 1) requestAnimationFrame(step); })(t1);
    await wait(4200);
    cap.classList.add('off'); await wait(700);
  }

  async function still() {
    var ok = function () { return true; };
    build(); stage.classList.add('wk-still');
    var f1 = await showGraph(0, ok, true), f2 = await showGraph(1, ok, true), f3 = await showGraph(2, ok, true);
    f1.nodes.forEach(function (n) { n.flat.forEach(function (f) { n.setLineTicket(f[0], f[1], 'done'); }); n.setLine(0, { met: true }); n.setLine(1, { met: true }); n.setReached('Reached just now'); });
    f1.el.classList.add('in', 'done'); f2.el.classList.add('in', 'run'); f3.el.classList.add('in');
    f1.wires.forEach(function (x) { lit(x.w); });
    var a = f2.cols[0][0]; a.setStage('working'); a.setRunning(true); a.setLineTicket(0, 0, 'done'); a.setLineTicket(0, 1, 'running');
    var w1 = c.cv.wire(f1.cols[3][0], f1.outA); lit(w1);
    var w2 = c.cv.wire(f1.outA, f2.inA); lit(w2);
    var w3 = c.cv.wire(f2.inA, a); lit(w3);
    c.cv.wire(f2.cols[2][0], f2.outA); c.cv.wire(f2.outA, f3.inA); c.cv.wire(f3.inA, f3.cols[0][0]);
    c.counts.g = 3; c.counts.t = tix(G[0]) + tix(G[1]) + tix(G[2]); bits();
    cam(0, (stage.clientWidth - 48) / (f3.x + f3.w + 40), 0);
    c.cv.redraw(); setCap(CAP3, true);
  }

  if (reduced) { still(); return; }
  build(); cam(0, kFor(fw(G[0]) + 20), 0);
  var gen = 0, live = false;
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) {
      live = true; var g = ++gen;
      (async function () { while (live && g === gen) await play(function () { return live && g === gen; }); })();
    } else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
