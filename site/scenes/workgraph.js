// Work graph scene: four plain lines become six outcomes and 39 tickets, then run in order over fourteen days.
// Built from the real app kit (window.AppUI). Loops only while on screen; one finished still under reduced motion.
(function () {
  'use strict';
  var root = document.querySelector('.workgraph');
  if (!root || !window.AppUI) return;
  var U = AppUI;
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  var PLAN = ['Make the game fun', 'then the store page, the trailer and the playtest, together', 'then send it to Apple', 'then tell everyone'];
  var STEP = [1, 2, 2, 2, 3, 4];
  // [id, title, [line, line], [tickets on line 1, tickets on line 2], world x, y]
  var N = [
    ['OF-11', 'Make the game fun', ['Strangers play it and ask for another go', 'Jump and fall feel right on a phone'], [4, 4], 340, 170],
    ['OF-12', 'The store page', ['Screenshots and words say what it is', 'Price and age rating are filled in'], [3, 3], 790, 0],
    ['OF-13', 'The trailer', ['A 30 second trailer shows the best moment', 'It plays with the sound off'], [3, 2], 790, 170],
    ['OF-14', 'The playtest', ['Twenty people finish a level', 'Every crash they find is fixed'], [4, 3], 790, 340],
    ['OF-15', 'Send it to Apple', ['The build passes Apple’s checks', 'Apple approves it'], [3, 3], 1240, 170],
    ['OF-16', 'Tell everyone', ['The launch note reaches your list', 'The first posts are live'], [4, 3], 1690, 170]
  ];
  var W_NODE = 360, WORLD_W = 2050;
  var DAYS = [[1, 'Day 1'], [4, 'Day 4'], [7, 'Day 7'], [10, 'Day 10'], [14, 'Day 14']];
  var CAP_RUN = 'Four lines from you. Thirty-nine tickets from it. Fourteen days, start to end.';
  var CAP_STILL = 'You write the order. It works out the steps and gets through them.';

  var stage, cap, c; // c = the current build

  function build() {
    stage = el('div', 'wkstage appui');
    cap = el('p', 'wkcap off');
    root.replaceChildren(stage, cap);
    var cv = U.canvas({ width: '100%', height: '100%' });
    stage.appendChild(cv.el);
    var tb = cv.toolbar({ title: 'The Climb', bits: ['0 lines from you', '0 outcomes', '0 tickets'], needs: 0 });
    tb.setNeeds(0);
    var ruler = el('div', 'wkruler'); ruler.setAttribute('aria-hidden', 'true');
    ruler.appendChild(el('i')); var prog = el('s'); ruler.appendChild(prog);
    var labs = DAYS.map(function (d) { var e = el('em', null, d[1]); e.style.left = ((d[0] - 1) / 13 * 100) + '%'; ruler.appendChild(e); return e; });
    var stop = el('div', 'wkstop', 'Laptop closed');
    stage.appendChild(ruler); stage.appendChild(stop);
    cv.minimap(true);

    var plan = el('div', 'wkplan'); plan.appendChild(el('b', null, 'Your plan'));
    var rows = PLAN.map(function (t, i) { var r = el('div', 'wkrow'); r.appendChild(el('span', 'nw-n', String(i + 1))); r.appendChild(el('span', null, '')); plan.appendChild(r); return r; });
    var planNode = { el: plan, portY: 20 };
    cv.add(planNode, 0, 170);

    var nodes = N.map(function (d, i) {
      var n = U.outcomeNode({ id: d[0], title: d[1], width: W_NODE, lines: [] });
      n.i = i; n.flat = []; n.lineOf = [];
      return n;
    });
    var chip = el('div', 'wkwait', 'Waits for 3');
    chip.style.left = (N[4][4] + 8) + 'px'; chip.style.top = (N[4][5] - 36) + 'px';
    c = { cv: cv, tb: tb, ruler: ruler, prog: prog, labs: labs, stop: stop, plan: planNode, rows: rows, nodes: nodes, chip: chip, wires: [], counts: { l: 0, o: 0, t: 0 }, day: 1, paused: null };
    return c;
  }

  function bits() { c.tb.setBits([c.counts.l + (c.counts.l === 1 ? ' line from you' : ' lines from you'), c.counts.o + ' outcomes', c.counts.t + ' tickets']); }
  function setDay(d) {
    c.day = d; c.prog.style.width = ((d - 1) / 13 * 100) + '%';
    c.labs.forEach(function (e, i) { e.classList.toggle('on', d >= DAYS[i][0]); });
  }
  function cam(fx, k, ms) {
    var W = stage.clientWidth, H = stage.clientHeight;
    k = k == null ? Math.max(.4, Math.min(.82, W / 1380)) : k;
    var top = W < 760 ? 120 : 70;
    var y = top + ((H - top - 14) - 500 * k) / 2;
    c.cv.setView({ x: W / 2 - fx * k, y: y, k: k }, ms || 0);
  }
  function fit(ms) { var W = stage.clientWidth; cam(WORLD_W / 2, Math.min(.9, (W - 30) / WORLD_W), ms); }

  function appear(i, animate) {
    var n = c.nodes[i], e = n.el;
    if (animate) { e.style.opacity = '0'; e.style.transition = 'opacity .45s, left 0s, top 0s'; }
    c.cv.add(n, N[i][4], N[i][5]);
    var from = i === 0 ? c.plan : i <= 3 ? c.nodes[0] : i === 4 ? null : c.nodes[4];
    var froms = i === 4 ? [c.nodes[1], c.nodes[2], c.nodes[3]] : [from];
    froms.forEach(function (f, j) { var w = c.cv.wire(f, n); w.to = n; c.wires.push({ w: w, from: f, to: n, idx: j }); if (animate) w.draw(650); });
    if (animate) requestAnimationFrame(function () { e.style.opacity = '1'; });
    c.counts.o++; bits();
  }
  function wireTo(i) { return c.wires.filter(function (x) { return x.to === c.nodes[i]; }); }
  function wireDone(x) { x.w.el.classList.add('wkwire-done'); }

  function fillNode(i) {
    var n = c.nodes[i], d = N[i];
    d[2].forEach(function (t) { n.addLine(t); });
    n.flat = [];
    return n;
  }
  function fillTickets(i) {
    var n = c.nodes[i], d = N[i];
    d[3].forEach(function (cnt, l) {
      var arr = []; for (var j = 0; j < cnt; j++) arr.push({ state: 'todo', place: STEP[i] });
      n.setLine(l, arr);
      for (var k = 0; k < cnt; k++) n.flat.push([l, k]);
    });
    if (i === 4) { n.setStage('held'); n.el.classList.add('wkheld'); }
  }
  function countTo(target, ms) {
    var from = c.counts.t, t0 = performance.now(), cc = c;
    (function step(now) {
      if (cc !== c) return;
      var p = Math.min(1, (now - t0) / ms); c.counts.t = Math.round(from + (target - from) * (1 - Math.pow(1 - p, 3))); bits();
      if (p < 1) requestAnimationFrame(step);
    })(t0);
  }

  async function type(i, ok) {
    var r = c.rows[i], sp = r.lastChild, t = PLAN[i], per = Math.max(7, Math.min(22, 380 / t.length));
    c.rows.forEach(function (x) { x.classList.remove('cur'); }); r.classList.add('cur');
    for (var k = 1; k <= t.length && ok(); k++) { sp.textContent = t.slice(0, k); await wait(per); }
    c.counts.l = i + 1; bits();
    r.classList.remove('cur');
  }

  // one node runs, one ticket after another; stops wherever the laptop closes and picks up on the same square
  async function run(i, ms, ok) {
    var n = c.nodes[i], cc = c;
    n.setStage('working'); n.setRunning(true); n.el.classList.remove('wkheld');
    var perLine = [N[i][3][0], N[i][3][1]], done = [0, 0];
    for (var s = 0; s < n.flat.length; s++) {
      var f = n.flat[s];
      n.setLineTicket(f[0], f[1], 'running');
      c.cv.redraw();
      await wait(ms);
      while (c.paused && ok()) await c.paused;
      if (!ok() || cc !== c) return;
      n.setLineTicket(f[0], f[1], 'done');
      if (++done[f[0]] === perLine[f[0]]) n.setLine(f[0], { met: true });
    }
  }
  function reach(i, day) {
    var n = c.nodes[i];
    n.setRunning(false); n.setStage('done'); n.setReached('Reached on day ' + day); setDay(day);
    c.cv.redraw();
  }

  async function play(ok) {
    build(); setDay(1);
    cam((stage.clientWidth / 2) / .82 - 24, .82, 0);
    await wait(250); if (!ok()) return;
    await type(0, ok); appear(0, true); await wait(300); if (!ok()) return;
    await type(1, ok); await wait(100);
    for (var i = 1; i <= 3; i++) { appear(i, true); await wait(140); }
    if (!ok()) return;
    await wait(250); fit(1100);
    await type(2, ok); c.cv.add({ el: c.chip }, N[4][4] + 8, N[4][5] - 36); appear(4, true);
    await type(3, ok); appear(5, true);
    await wait(300); if (!ok()) return;
    // the steps nobody typed
    for (var j = 0; j < 6; j++) { fillNode(j); await wait(110); if (!ok()) return; }
    countTo(39, 1200);
    for (j = 0; j < 6; j++) { fillTickets(j); await wait(170); if (!ok()) return; }
    c.cv.redraw();
    await wait(900); if (!ok()) return;
    // the run
    cam(520, null, 1000);
    await wait(600);
    var n1 = run(0, 190, ok);
    await wait(1400);
    cam(930, null, 1400);
    await n1; if (!ok()) return;
    reach(0, 3); wireTo(1).concat(wireTo(2), wireTo(3)).forEach(function (x) { x.w.el.classList.add('wkwire-done'); });
    c.cv.setView({}, 0);
    await wait(250);
    cam(1060, null, 1500);
    var p = [run(1, 300, ok), run(2, 300, ok), run(3, 300, ok)];
    await wait(950); if (!ok()) return;
    // the laptop closes
    var release; c.paused = new Promise(function (r) { release = r; });
    stage.classList.add('wkdim'); c.stop.classList.add('on');
    await wait(1300);
    c.stop.classList.remove('on'); stage.classList.remove('wkdim');
    c.paused = null; release();
    var left = 3;
    var land = function (i, day, k) {
      return p[i - 1].then(function () {
        if (!ok()) return;
        reach(i, day); wireDone(wireTo(4)[i - 1]);
        left--; c.chip.textContent = left ? 'Waits for ' + left : 'Woke up'; c.chip.classList.toggle('go', !left);
        if (!left) { c.nodes[4].setStage('working'); }
      });
    };
    await Promise.all([land(1, 7), land(2, 8), land(3, 9)]); if (!ok()) return;
    // wakes the instant the last one lands
    var n5 = run(4, 220, ok);
    await wait(500);
    cam(1500, null, 1300);
    await n5; if (!ok()) return;
    reach(4, 11); wireDone(wireTo(5)[0]);
    c.chip.style.opacity = '0';
    var n6 = run(5, 200, ok);
    await wait(500); cam(1700, null, 1000);
    await n6; if (!ok()) return;
    reach(5, 14);
    await wait(400);
    fit(1200);
    await wait(900); cap.textContent = CAP_RUN; cap.classList.remove('off');
    await wait(3400);
    cap.classList.add('off'); await wait(600);
  }

  function still() {
    build(); stage.classList.add('wk-still');
    c.plan.el.style.left = '0px';
    PLAN.forEach(function (t, i) { c.rows[i].lastChild.textContent = t; });
    for (var i = 0; i < 6; i++) { appear(i, false); fillNode(i); fillTickets(i); }
    c.counts.l = 4; c.counts.t = 39; bits();
    for (i = 0; i < 4; i++) {
      var n = c.nodes[i];
      n.flat.forEach(function (f) { n.setLineTicket(f[0], f[1], 'done'); });
      n.setLine(0, { met: true }); n.setLine(1, { met: true });
      n.setReached('Reached on day ' + [3, 7, 8, 9][i]);
    }
    var n5 = c.nodes[4]; n5.setStage('working'); n5.setRunning(true); n5.el.classList.remove('wkheld');
    n5.setLineTicket(0, 0, 'done'); n5.setLineTicket(0, 1, 'done'); n5.setLineTicket(0, 2, 'running');
    c.wires.forEach(function (x) { if (x.to !== c.nodes[5]) wireDone(x); });
    setDay(11); fit(0); c.cv.redraw();
    cap.textContent = CAP_STILL; cap.classList.remove('off');
  }

  if (reduced) { still(); return; }
  build(); setDay(1); fit(0);
  var gen = 0, live = false;
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) {
      live = true; var g = ++gen;
      (async function () { while (live && g === gen) await play(function () { return live && g === gen; }); })();
    } else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
