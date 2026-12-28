// Work streams scene: a tangled graph of ~40 outcomes is sorted into four streams the person names. Each stream is a small
// dependency graph laid out left to right; nodes go green in dependency order at their own pace; then a fifth stream is added
// and a few nodes re-home into it. One canvas, drawn as a pure function of time, so any frame can be rendered with ?st=<seconds>
// (test only). Loops only while on screen; a still frame for reduced motion.
(function () {
  'use strict';
  var root = document.querySelector('.streams');
  if (!root) return;
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var PERIOD = 15.2, FADE = 14.7;
  var GREEN = ofc('8fd08e'), GREEN2 = ofc('6fb06e'), BASE = ofc('141516'), BORDER = ofc('2c2e34'), WHITE = ofc('e6e3dc');
  // cols: nodes per dependency depth; leaf: a side task nobody waits on (it later re-homes to the added stream)
  var ST = [
    { col: ofc('7fb0ff'), cols: [1, 3, 2, 3, 1, 1], leaf: 2, dur: 1.2 },
    { col: ofc('c59bff'), cols: [2, 1, 3, 3, 2, 1], leaf: 3, dur: 1.4 },
    { col: ofc('6fd6c4'), cols: [1, 2, 3, 2, 1, 1], leaf: 2, dur: 1.5 },
    { col: ofc('f08fb0'), cols: [1, 3, 2, 3, 2, 1], leaf: 4, dur: 1.5 }
  ];
  var NC = 6, NEWNAME = 'The book', ARR = [.5, 3.2, 5.4, 7.4], RS = ARR.map(function (a) { return a + 1.9; });
  var PROJ = { game: 'The Climb', app: 'Tally', growth: 'Win customers' }, ORDER = ['game', 'app', 'growth'];
  function mkRand(seed) { return function () { seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function rgb(h) { var p = parseInt(h.slice(1), 16); return [(p >> 16) & 255, (p >> 8) & 255, p & 255]; }
  function mixv(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function css(c) { return 'rgb(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ')'; }
  function cl(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
  function eio(x) { x = cl(x); return x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; }
  function eo(x) { x = cl(x); return 1 - Math.pow(1 - x, 3); }
  var cBase = rgb(BASE), cBorder = rgb(BORDER), cGreen = rgb(GREEN), cGreen2 = rgb(GREEN2), cWhite = rgb(WHITE), cBar = rgb(ofc('2b2d33'));
  ST.forEach(function (s) { s.rgb = rgb(s.col); });

  // ---- the data: nodes with dependencies, cross-stream wires, who re-homes. Rebuilt when the demo's story changes ----
  var nodes, wires, grid, moved;
  function storyId() { var v = document.documentElement.dataset.story; return PROJ[v] ? v : 'game'; }
  function init() {
    var id = storyId(), names = [PROJ[id]].concat(ORDER.filter(function (k) { return k !== id; }).map(function (k) { return PROJ[k]; }), ['Churn report']);
    ST.forEach(function (s, l) { s.name = names[l]; });
    var R = mkRand(5); nodes = []; wires = []; grid = [];
    ST.forEach(function (s, l) {
      grid[l] = [];
      s.cols.forEach(function (m, c) {
        grid[l][c] = [];
        for (var r = 0; r < m; r++) { var n = { s: l, c: c, r: r, m: m, par: [], leaf: c === s.leaf && r === m - 1, doneAt: 0, mvj: -1, sr: 0, sm: 1, arr: ARR[l] + .35 + c * .25 }; grid[l][c].push(n); nodes.push(n); }
      });
      for (var c = 1; c < NC; c++) {
        var prev = grid[l][c - 1].filter(function (n) { return !n.leaf; }), cur = grid[l][c], a = prev.length, b = cur.length, has = {};
        cur.forEach(function (n, j) { var p = prev[Math.round(j * (a - 1) / Math.max(1, b - 1))]; n.par.push(p); has[prev.indexOf(p)] = 1; });
        prev.forEach(function (p, i) { if (!has[i]) cur[Math.round(i * (b - 1) / Math.max(1, a - 1))].par.push(p); });
        cur.forEach(function (n) { if (a > 1 && n.par.length === 1 && R() < .45) { var i = prev.indexOf(n.par[0]), q = prev[i + (i + 1 < a ? 1 : -1)]; if (q && n.par.indexOf(q) < 0) n.par.push(q); } });
      }
    });
    function cross(la, ca, lb) { // one stream feeding another, through the gutter between two neighbouring columns
      var down = lb > la, A = grid[la][ca], B = grid[lb][ca + 1], a = down ? A[A.length - 1] : A[0], b = down ? B[0] : B[B.length - 1];
      if (a.leaf) a = A[down ? A.length - 2 : 1]; b.par.push(a);
    }
    cross(1, 2, 2); cross(2, 3, 3);
    nodes.forEach(function (n) { n.par.forEach(function (p) { wires.push({ a: p, b: n, x: p.s !== n.s }); }); });
    moved = nodes.filter(function (n) { return n.leaf; }).sort(function (a, b) { return a.c - b.c || a.s - b.s; });
    moved.forEach(function (n, j) { n.mvj = j; n.whiteAt = 11.95 + j * .12; n.mvAt = 12.45 + j * .14; });
    moved.forEach(function (n) { var same = moved.filter(function (q) { return q.c === n.c; }); n.sm = same.length; n.sr = same.indexOf(n); });
    for (var mi = 1; mi < moved.length; mi++) { var mb = moved[mi]; moved.filter(function (q) { return q.c === mb.c - 1; }).forEach(function (q) { wires.push({ a: q, b: mb, x: false, sound: true }); }); }
    for (var c0 = 0; c0 < NC; c0++) nodes.filter(function (n) { return n.c === c0; }).forEach(function (n) { // dependency order, at the stream's own pace
      var st = RS[n.s] + R() * .3; n.par.forEach(function (p) { if (p.doneAt > st) st = p.doneAt; });
      n.doneAt = st + ST[n.s].dur * (.7 + R() * .6);
    });
    moved.forEach(function (n) { n.doneAt = 1e9; });
  }
  init();
  // each caption says what the heading does not, and holds 3 s or more
  var CAPS = [[0, 3.2, 'The demo goal is the first stream.'], [3.2, 7.4, 'Each stream is its own work graph.'], [7.4, 10.9, 'Each one moves at its own pace.'], [10.9, PERIOD, 'Add one any time. Side work moves into it.']];
  var card = root.closest('.fcard'), beatEl = null, beatTxt = null;
  function setBeat(txt) { // the caption lives in the card's header, under the heading; one change per beat
    if (!card || txt === beatTxt) return; beatTxt = txt;
    if (!beatEl) { var fh = card.querySelector('.fhead'); if (!fh) return; beatEl = fh.querySelector('.fbeat'); if (!beatEl) { beatEl = document.createElement('p'); beatEl.className = 'fbeat'; fh.appendChild(beatEl); } }
    var el = beatEl; if (!el.textContent) { el.textContent = txt; return; }
    el.classList.add('swap'); setTimeout(function () { if (beatTxt === txt) { el.textContent = txt; el.classList.remove('swap'); } }, 180);
  }

  // ---- drawing ----
  var cv, ctx, W = 0, H = 0, dpr = 1, raf = 0, alive = false, tok = 0, fixed = null;
  var q = /[?&]st=([\d.]+)/.exec(location.search); if (q) fixed = parseFloat(q[1]);
  function build() { cv = document.createElement('canvas'); root.replaceChildren(cv); ctx = cv.getContext('2d'); dpr = Math.min(2, window.devicePixelRatio || 1); }
  function fit() { var w = root.clientWidth, h = root.clientHeight; if (w === W && h === H) return; W = w; H = h; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  function rr(x, y, w, h, r) { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h); }
  var FONT = '600 13px Inter, system-ui, -apple-system, sans-serif';

  function render(t) {
    fit();
    var compact = W < 520, colW = compact ? 74 : 150, X0 = colW + 14, y0 = 12, bot = H - 14, area = bot - y0;
    var e = eio((t - 12.2) / .8), band = area / 5, pitch = (W - X0 - 14) / NC, nw = Math.max(18, Math.min(44, pitch * .5)), nh = Math.max(12, Math.min(22, band * .19));
    var fade = t > FADE ? 1 - cl((t - FADE) / (PERIOD - FADE)) : 1;
    function laneTop(l) { return y0 + l * band; }
    function slot(l, c, r, m) { return [X0 + (c + .5) * pitch, laneTop(l) + band * (.5 + (r - (m - 1) / 2) * .34)]; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); ctx.globalAlpha = fade;
    ctx.textBaseline = 'middle'; ctx.lineCap = 'round';

    for (var l = 0; l < 5; l++) { // lane bands
      var tint = l < 4 ? ST[l].rgb : cWhite, a2 = l < 4 ? eo((t - ARR[l]) / .6) : eo((t - 12.2) / .8), c3 = (tint[0] | 0) + ',' + (tint[1] | 0) + ',' + (tint[2] | 0);
      // a stream not started yet still has its place: an empty dashed slot, so the card is never half empty
      if (a2 < 1) { ctx.globalAlpha = fade * (1 - a2); ctx.strokeStyle = 'rgba(242,239,233,.16)'; ctx.lineWidth = 1; ctx.setLineDash([5, 5]); rr(10.5, laneTop(l) + 2.5, W - 21, band - 5, 12); ctx.stroke(); ctx.setLineDash([]); }
      if (a2 <= 0) continue;
      ctx.globalAlpha = fade * a2; ctx.fillStyle = 'rgba(' + c3 + ',' + (l ? .045 : .07) + ')'; rr(10, laneTop(l) + 2, W - 20, band - 4, 12); ctx.fill();
      if (!l) { ctx.strokeStyle = 'rgba(' + c3 + ',.22)'; ctx.lineWidth = 1; ctx.stroke(); }
    }
    ctx.globalAlpha = fade;

    var P = new Map();
    nodes.forEach(function (n) {
      var p = slot(n.s, n.c, n.r, n.m), g = 1, a = eo((t - n.arr) / .4);
      p = [p[0] - (1 - a) * 14, p[1]];
      var lane = n.s, tintv = ST[n.s].rgb, done = 0, mvp = 0;
      if (n.mvj >= 0) {
        var wt = eo((t - n.whiteAt) / .3), m = eio((t - n.mvAt) / 1.0), sp = slot(4, n.c, n.sr, n.sm);
        tintv = mixv(tintv, cWhite, wt); mvp = m; p = [p[0], p[1] + (sp[1] - p[1]) * m]; if (m >= .5) lane = 4;
      } else done = eo((t - n.doneAt) / .25);
      var run = 0;
      if (!done && t >= RS[n.s] && n.mvj < 0) { run = 1; n.par.forEach(function (q) { if (q.doneAt > t) run = 0; }); }
      P.set(n, { x: p[0], y: p[1], a: a, tint: tintv, g: g, done: done, mvp: mvp, run: run, lane: lane, n: n });
    });

    ctx.lineWidth = 1.3; // wires: right edge of a node to the left edge of the next, always left to right
    wires.forEach(function (w) {
      var A = P.get(w.a), B = P.get(w.b), al = Math.min(A.a, B.a) * (w.sound ? eo((t - (w.b.mvAt + 1.0)) / .5) : w.b.mvj >= 0 ? 1 - cl(B.mvp * 2.5) : 1); if (al <= .02) return;
      var x1 = A.x + nw / 2, y1 = A.y, x2 = B.x - nw / 2, y2 = B.y, k = Math.max(20, Math.abs(x2 - x1) / 2), gl = Math.min(A.g, B.g), col;
      if (B.done > .02) col = 'rgba(143,208,142,' + (.35 + .5 * B.done) + ')';
      else if (w.sound) col = 'rgba(230,227,220,.4)';
      else if (w.x) col = 'rgba(190,190,200,' + (.2 + .22 * gl) + ')';
      else { var tc = ST[w.a.s].rgb; col = gl < .5 ? 'rgba(' + (52 + gl * 40 | 0) + ',' + (52 + gl * 40 | 0) + ',58,' + (.9 - gl) + ')' : 'rgba(' + tc[0] + ',' + tc[1] + ',' + tc[2] + ',' + (.14 + .36 * gl) + ')'; }
      ctx.globalAlpha = fade * al; ctx.strokeStyle = col; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.bezierCurveTo(x1 + k, y1, x2 - k, y2, x2, y2); ctx.stroke();
    });

    P.forEach(function (o) {
      if (o.a <= .01) return;
      var w = nw, h = nh, x = o.x - w / 2, y = o.y - h / 2, tn = o.tint, d = o.done;
      var fill = mixv(cBase, tn, .13 * o.g + (o.n.mvj >= 0 && t > o.n.whiteAt ? .1 : 0)), bd = mixv(cBorder, tn, .62 * o.g), bar = mixv(cBar, tn, .45 * o.g);
      if (d > 0) { fill = mixv(fill, cGreen, d); bd = mixv(bd, cGreen, d); bar = mixv(bar, cGreen2, d); }
      var pulse = o.run ? .5 + .5 * Math.sin(t * 6 + o.n.c + o.n.s) : 0;
      ctx.globalAlpha = fade * o.a;
      if (pulse) { bd = mixv(bd, tn, .5 + .4 * pulse); ctx.shadowColor = 'rgba(' + (tn[0] | 0) + ',' + (tn[1] | 0) + ',' + (tn[2] | 0) + ',' + (.35 * pulse) + ')'; ctx.shadowBlur = 8; }
      ctx.fillStyle = css(fill); ctx.strokeStyle = css(bd); ctx.lineWidth = 1.2; rr(x, y, w, h, 5); ctx.fill(); ctx.stroke(); ctx.shadowBlur = 0; ctx.shadowColor = 'transparent';
      ctx.fillStyle = css(bar); ctx.fillRect(x + w * .14, y + h * .3, w * .5, Math.max(1.5, h * .13)); ctx.fillRect(x + w * .14, y + h * .6, w * .28, Math.max(1.5, h * .13));
    });
    ctx.globalAlpha = fade;

    var cnt = [0, 0, 0, 0, 0], tot = [0, 0, 0, 0, 0], run = [0, 0, 0, 0, 0];
    P.forEach(function (o) { if (o.a > .5) { tot[o.lane]++; if (o.done > .5) cnt[o.lane]++; else if (o.run) run[o.lane]++; } });

    ctx.font = FONT;
    function pill(x, y, txt, tint, a, dashed, caret) {
      var tw = ctx.measureText(txt).width, w = tw + 36, h = 26, c = (tint[0] | 0) + ',' + (tint[1] | 0) + ',' + (tint[2] | 0);
      ctx.globalAlpha = fade * a; ctx.fillStyle = 'rgba(' + c + ',.16)'; ctx.strokeStyle = 'rgba(' + c + ',.65)'; ctx.lineWidth = 1.2; ctx.setLineDash(dashed ? [4, 3] : []); rr(x, y, w, h, 13); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = 'rgb(' + c + ')'; ctx.beginPath(); ctx.arc(x + 14, y + h / 2, 3.5, 0, 6.3); ctx.fill();
      ctx.fillStyle = ofc('f2efe9'); ctx.textAlign = 'left'; ctx.fillText(txt, x + 25, y + h / 2 + .5);
      if (caret) { ctx.fillStyle = ofc('f2efe9'); ctx.fillRect(x + 25 + tw + 2, y + 6, 1.5, 14); }
      ctx.globalAlpha = fade;
    }
    function countLine(x, y, l, a, running) {
      ctx.globalAlpha = fade * a; ctx.textAlign = 'left';
      if (running == null) { ctx.fillStyle = ofc('8a857c'); ctx.fillText(tot[l] + ' queued', x, y); }
      else { var d = cnt[l] + ' done'; ctx.fillStyle = GREEN; ctx.fillText(d, x, y); var dw = ctx.measureText(d).width; ctx.fillStyle = ofc('8a857c'); ctx.fillText(compact ? '' : ' · ' + running + ' running', x + dw, y); }
      ctx.globalAlpha = fade;
    }
    for (var s = 0; s < 4; s++) {
      var pa = eo((t - ARR[s]) / .45); if (pa <= 0) continue;
      var py = laneTop(s) + 9, px = 24 - (1 - pa) * 14;
      pill(px, py, ST[s].name, ST[s].rgb, pa, false);
      countLine(26, py + 42, s, pa, t >= RS[s] ? run[s] : null);
      if (!s) { var tc = ST[0].rgb; ctx.globalAlpha = fade * pa * .8; ctx.fillStyle = 'rgb(' + tc.join(',') + ')'; ctx.textAlign = 'left'; ctx.fillText('From the demo', 26, py + 62); ctx.globalAlpha = fade; }
    }
    var np = eo((t - 10.9) / .4);
    if (np > 0) {
      var ty = laneTop(4) + 9, typed = (t - 11.7) / .5, label = typed < 0 ? '+ New stream' : typed < 1 ? NEWNAME.slice(0, Math.max(1, Math.ceil(typed * NEWNAME.length))) : NEWNAME;
      pill(24, ty, label, typed < 1 ? [150, 146, 138] : cWhite, np, typed < 1, typed >= 0 && typed < 1 && ((t * 3) | 0) % 2 === 0);
      if (e > .3) countLine(26, ty + 42, 4, cl((e - .3) / .4), null);
    }

    var cap = ''; CAPS.forEach(function (c) { if (t >= c[0] && t < c[1]) cap = c[2]; }); setBeat(cap);
    ctx.globalAlpha = 1; ctx.textBaseline = 'middle';
  }

  function restart() {
    init();
    if (fixed != null || reduced) { render(fixed != null ? fixed : 13.8); return; }
    if (alive) { tok++; cancelAnimationFrame(raf); loop(++tok); }
  }
  document.addEventListener('of:story', restart);
  function loop(my) { var t0 = performance.now(); (function f(now) { if (my !== tok || !alive) return; render(((now - t0) / 1000) % PERIOD); raf = requestAnimationFrame(f); })(t0); }

  build();
  var still = fixed != null ? fixed : reduced ? 13.8 : null;
  if (still != null) { render(still); new ResizeObserver(function () { render(still); }).observe(root); window.addEventListener('load', function () { render(still); }); return; }
  render(0);
  new IntersectionObserver(function (es) {
    if (es[0].isIntersecting && !alive) { alive = true; loop(++tok); }
    else if (!es[0].isIntersecting && alive) { alive = false; tok++; cancelAnimationFrame(raf); }
  }, { threshold: 0.3 }).observe(root);
})();
