// Work graph scene: one node, a second, a third, then the graph accelerates into a sprawl of hundreds, the camera pulling back
// without a jump until each node is touch-target size; then every node flips green in a wave and confetti falls.
// First three nodes are the app's real cards (window.AppUI); the rest are drawn on a canvas. Loops only while on screen.
(function () {
  'use strict';
  var root = document.querySelector('.workgraph');
  if (!root || !window.AppUI) return;
  var U = AppUI;
  var CARD = !!root.closest('.fcard');
  var reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  var NW = 280, NH = 104, TARGET = 440, BUCKET = 400, GAP = 36;
  var STORY = {
    game: [['OF-21', 'The game exists', ['Strangers play it and ask for another go', 'Jump and fall feel right'], [3, 2]], ['OF-22', 'The store page', ['Screenshots and words say what it is', 'Price and age rating are set'], [2, 2]], ['OF-23', 'Launch day', ['The build passes Apple’s checks', 'The launch note reaches your list'], [2, 2]]],
    app: [['OF-21', 'The app', ['A person can add what they owe and who owes them', 'The totals are right on every screen'], [3, 2]], ['OF-22', 'Billing', ['Plans and prices are set up', 'A card can be charged and refunded'], [2, 2]], ['OF-23', 'First 20 customers', ['Twenty people have signed up', 'Each one has paid once'], [2, 2]]],
    growth: [['OF-21', 'Who to reach', ['A list of the right companies is built', 'Each has a named person to contact'], [3, 2]], ['OF-22', 'Outreach', ['A first message is written for each', 'Follow-ups go out on schedule'], [2, 2]], ['OF-23', 'Ten calls a month', ['Ten calls are booked every month', 'Each call has notes and a next step'], [2, 2]]]
  };
  var FIRST = [['OF-21', 'The game works', ['Strangers play it and ask for another go', 'Jump and fall feel right'], [3, 2]],
    ['OF-22', 'The store page', ['Screenshots and words say what it is', 'Price and age rating are set'], [2, 2]],
    ['OF-23', 'Launch day', ['The build passes Apple’s checks', 'The launch note reaches your list'], [2, 2]]];
  function pickStory() { var v = document.documentElement.dataset.story; if (CARD && STORY[v]) FIRST = STORY[v]; else if (CARD) FIRST = STORY.game; }
  pickStory();
  var COLORS = ['#8fd08e', '#9bb8e8', '#E0A458', '#f2efe9'];
  var GREEN = '#8fd08e', GREEN2 = '#6fb06e';

  var stage, cap, cv, cvs, ctx, conf, cctx, S;

  function mkRand(seed) { return function () { seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  function build() {
    stage = el('div', 'wkstage appui'); cap = el('p', 'wkcap off');
    root.replaceChildren(stage, cap);
    cv = U.canvas({ width: '100%', height: '100%' });
    stage.appendChild(cv.el);
    cvs = el('canvas', 'wkdraw'); conf = el('canvas', 'wkconf');
    stage.appendChild(cvs); stage.appendChild(conf);
    ctx = cvs.getContext('2d'); cctx = conf.getContext('2d');
    S = { cols: [], colIdx: 3, alive: true, rand: mkRand(11), nodes: [], wires: [], hash: {}, count: 0, grow: false, i: 0, next: 0, view: { cx: 0, cy: 0, lk: Math.log(1.15) }, last: 0,
      waveAt: 0, waveMax: 1, parts: [], confAt: 0, dpr: Math.min(2, window.devicePixelRatio || 1), W: 0, H: 0 };
    size();
  }
  function size() {
    var W = stage.clientWidth, H = stage.clientHeight;
    if (W === S.W && H === S.H) return;
    S.W = W; S.H = H;
    [cvs, conf].forEach(function (c) { c.width = W * S.dpr; c.height = H * S.dpr; });
  }
  var beatEl = null, beatTxt = null;
  function setBeat(txt) {
    if (txt === beatTxt) return; beatTxt = txt;
    var card = root.closest('.fcard'), fh = card && card.querySelector('.fhead'); if (!fh) return;
    if (!beatEl || !beatEl.isConnected) { beatEl = fh.querySelector('.fbeat'); if (!beatEl) { beatEl = document.createElement('p'); beatEl.className = 'fbeat'; fh.appendChild(beatEl); } }
    var el = beatEl; if (!el.textContent || !txt) { el.textContent = txt; return; }
    el.classList.add('swap'); setTimeout(function () { if (beatTxt === txt) { el.textContent = txt; el.classList.remove('swap'); } }, 180);
  }
  function capOff() { if (CARD) setBeat(''); else cap.classList.add('off'); }
  function setCap(t, instant) {
    if (CARD) { setBeat(t); return Promise.resolve(); }
    if (instant) { cap.textContent = t; cap.classList.remove('off'); return Promise.resolve(); }
    cap.classList.add('off');
    return wait(380).then(function () { if (t) { cap.textContent = t; cap.classList.remove('off'); } });
  }

  // ---- placement ----
  function overlaps(r) {
    var x0 = Math.floor((r.x - GAP) / BUCKET), x1 = Math.floor((r.x + r.w + GAP) / BUCKET), y0 = Math.floor((r.y - GAP) / BUCKET), y1 = Math.floor((r.y + r.h + GAP) / BUCKET);
    for (var a = x0; a <= x1; a++) for (var b = y0; b <= y1; b++) {
      var l = S.hash[a + ',' + b]; if (!l) continue;
      for (var i = 0; i < l.length; i++) { var q = l[i]; if (r.x < q.x + q.w + GAP && r.x + r.w + GAP > q.x && r.y < q.y + q.h + GAP && r.y + r.h + GAP > q.y) return true; }
    }
    return false;
  }
  function insert(n) {
    var x0 = Math.floor(n.x / BUCKET), x1 = Math.floor((n.x + n.w) / BUCKET), y0 = Math.floor(n.y / BUCKET), y1 = Math.floor((n.y + n.h) / BUCKET);
    for (var a = x0; a <= x1; a++) for (var b = y0; b <= y1; b++) (S.hash[a + ',' + b] = S.hash[a + ',' + b] || []).push(n);
  }
  function addNode(x, y, w, h, kind, now, extra) {
    var n = { x: x, y: y, w: w, h: h, kind: kind, born: now, flip: 0, sq: 3 + Math.floor(S.rand() * 3) };
    if (extra) for (var k in extra) n[k] = extra[k];
    S.nodes.push(n); insert(n); S.count++;
    if (kind !== 'mini') { S.minX = Math.min(S.minX == null ? x : S.minX, x); }
    return n;
  }
  function wire(a, b, now) { S.wires.push({ a: a, b: b, born: now, flip: 0 }); }
  function place(p, now, kind, dirY) {
    var R = S.rand, w = kind === 'cluster' ? 330 : NW, h = kind === 'cluster' ? 250 : NH;
    for (var t = 0; t < 14; t++) {
      var spread = 1 + t * .25, x, y;
      var xs = CARD ? .5 : 1, ys = CARD ? 1.7 : 1;
      if (kind === 'chain') { x = p.x + p.w + (70 + R() * 60 * spread) * xs; y = p.y + (R() - .5) * 120 * spread * ys; }
      else if (kind === 'branch') { var up = dirY || (R() < .5 ? -1 : 1); x = p.x + p.w + (50 + R() * 110 * spread) * xs; y = p.y + up * (NH + 50 + R() * 90 * spread) * (CARD ? 1.4 : 1); }
      else { x = p.x + p.w + (70 + R() * 80 * spread) * xs; y = p.y + (R() - .5) * 260 * spread * ys; }
      var r = { x: x, y: y, w: w, h: h };
      if (!overlaps(r)) return r;
    }
    return null;
  }
  function nearestLeft(r, not) {
    var best = null, bd = 1e9;
    for (var i = S.nodes.length - 1; i >= 0 && i > S.nodes.length - 90; i--) {
      var q = S.nodes[i]; if (q === not || q.kind === 'mini') continue;
      if (q.x + q.w + 30 > r.x) continue;
      var dy = Math.abs(q.y - r.y), dx = r.x - q.x - q.w; if (dy > 300 || dx > 600) continue;
      var d = dy + dx * .5; if (d < bd) { bd = d; best = q; }
    }
    return best;
  }
  function pickParent() {
    var R = S.rand, pool = S.nodes.filter(function (n) { return n.kind !== 'mini'; });
    var bw = S.maxX - S.minX0, bh = S.maxY - S.minY;
    if (R() < (CARD ? .2 : .5)) return pool[Math.max(0, pool.length - 1 - Math.floor(R() * Math.min(pool.length, 14)))];
    return pool[Math.floor(R() * pool.length)];
  }
  // ---- card mode: a seeded layered dependency graph that braids, narrows through bottlenecks, and grows wider and faster ----
  var PITCH = NW + 110, ROW = NH + 16, CY = 75;
  var COLW = [3, 7, 4, 2, 6, 11, 8, 3, 5, 14, 9, 4, 12, 18, 10, 5, 16, 24, 20, 26, 30, 28, 32, 36], NCOL = 3 + COLW.length, KEND = .17;
  function addColumn(ci, now, spread) {
    var R = S.rand, w = COLW[ci - 3], prev = S.cols[ci - 1], col = [], shift = (R() - .5) * ROW * Math.min(w, 7) * .5, i, n;
    for (i = 0; i < w; i++) {
      var yc = CY + (i - (w - 1) / 2) * ROW + shift * (R() < .5 ? 1 : .6) + (R() - .5) * ROW * .45;
      n = addNode(ci * PITCH + (R() - .5) * 50, yc - NH / 2, NW, NH, 'card', now + (spread * i / Math.max(1, w)), { col: ci, dead: ci > 4 && w > 4 && R() < .12 });
      col.push(n);
    }
    col.sort(function (a, b) { return a.y - b.y; });
    var pool = prev.filter(function (q) { return !q.dead; }); if (!pool.length) pool = prev;
    var a = pool.length, has = {}, wr = function (p, c) { if (c.par && c.par.indexOf(p) >= 0) return; (c.par = c.par || []).push(p); has[pool.indexOf(p)] = 1; wire(p, c, c.born); };
    col.forEach(function (c, j) {
      var f = w > 1 ? j / (w - 1) : .5, base = Math.round(f * (a - 1)), k = 1 + (R() < .35 ? 1 : 0) + (R() < .12 ? 1 : 0);
      wr(pool[base], c);
      for (var z = 1; z < k; z++) { var q = pool[Math.max(0, Math.min(a - 1, base + (R() < .5 ? -z : z)))]; wr(q, c); }
    });
    pool.forEach(function (p, i2) { if (!has[i2]) wr(p, col[Math.round(i2 / Math.max(1, a - 1) * (w - 1))]); });
    S.cols[ci] = col; S.colIdx = ci + 1;
  }
  function spawnCard(now) { var ci = S.colIdx; addColumn(ci, now, Math.min(500, 120 + 9000 / (ci * ci))); S.i++; S.next += Math.max(110, 900 * Math.pow(.8, ci - 3)); }
  // one growth event: a chain, a fan-out, a branch up or down, a join, or a node that opens into a small cluster
  function spawn(now) {
    var R = S.rand, p = pickParent(), roll = R(), r, n, made = 0;
    var bw = S.maxX - S.minX0, bh = Math.max(1, S.maxY - S.minY), dirY = 0;
    if (bw / bh > (CARD ? Math.max(1, S.W / S.H) * 1.05 : 1.75) && S.nodes.length > 12) { // too wide: grow up and down from the edges, away from the middle
      var cy = (S.maxY + S.minY) / 2, pool = S.nodes.filter(function (m) { return m.kind !== 'mini'; });
      p = pool[0]; for (var z = 0; z < 14; z++) { var c2 = pool[Math.floor(R() * pool.length)]; if (Math.abs(c2.y - cy) > Math.abs(p.y - cy)) p = c2; }
      dirY = p.y < cy ? -1 : 1; roll = .36 + R() * .3;
    }
    if (roll < .34) { r = place(p, now, 'chain'); if (r) { n = addNode(r.x, r.y, r.w, r.h, 'card', now); wire(p, n, now); } }
    else if (roll < .52) {
      var kids = 2 + (R() < .4 ? 1 : 0), baseY = dirY ? p.y + (dirY < 0 ? -(kids - 1) * (NH + 60) : 0) : p.y - (kids - 1) * 80;
      for (var i = 0; i < kids; i++) {
        r = null; for (var t = 0; t < 8 && !r; t++) { var q = { x: p.x + p.w + 80 + R() * 90, y: baseY + i * (NH + 60) + (R() - .5) * 50 * (1 + t * .3), w: NW, h: NH }; if (!overlaps(q)) r = q; }
        if (r) { n = addNode(r.x, r.y, r.w, r.h, 'card', now + i * 30); wire(p, n, now + i * 30); }
      }
    }
    else if (roll < .68) { r = place(p, now, 'branch', dirY); if (r) { n = addNode(r.x, r.y, r.w, r.h, 'card', now); wire(p, n, now); var r2 = place(n, now, 'branch', dirY || undefined); if (r2) { var n2 = addNode(r2.x, r2.y, r2.w, r2.h, 'card', now + 40); wire(n, n2, now + 40); } } }
    else if (roll < .86) { r = place(p, now, 'join'); if (r) { n = addNode(r.x, r.y, r.w, r.h, 'card', now); wire(p, n, now); var q2 = nearestLeft(r, p); if (q2) wire(q2, n, now); } }
    else {
      r = place(p, now, 'cluster');
      if (r) {
        n = addNode(r.x, r.y, r.w, r.h, 'cluster', now); wire(p, n, now);
        var offs = [[18, 36], [122, 28], [226, 46], [34, 138], [140, 146], [236, 150]], prev = null;
        offs.slice(0, 5 + (R() < .5 ? 1 : 0)).forEach(function (o, k) {
          var m = addNode(r.x + o[0] + (R() - .5) * 8, r.y + o[1] + (R() - .5) * 10, 72, 34, 'mini', now + 60 + k * 40);
          if (prev && k % 3) wire(prev, m, now + 60 + k * 40); prev = m;
        });
      }
    }
    S.nodes.forEach(function () {});
    return n;
  }
  function bounds() {
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (var i = 0; i < S.nodes.length; i++) { var n = S.nodes[i]; if (n.x < x0) x0 = n.x; if (n.y < y0) y0 = n.y; if (n.x + n.w > x1) x1 = n.x + n.w; if (n.y + n.h > y1) y1 = n.y + n.h; }
    S.minX0 = x0; S.minY = y0; S.maxX = x1; S.maxY = y1;
    return { x0: x0, y0: y0, x1: x1, y1: y1 };
  }

  // ---- drawing ----
  var easeOut = function (p) { return 1 - Math.pow(1 - p, 3); };
  function rr(c, x, y, w, h, r) { if (c.roundRect) { c.beginPath(); c.roundRect(x, y, w, h, r); } else { c.beginPath(); c.rect(x, y, w, h); } }
  function cubic(c, x1, y1, x2, y2, p) {
    var k = Math.max(50, Math.abs(x2 - x1) / 2), ax = x1 + k, bx = x2 - k;
    if (p >= 1) { c.moveTo(x1, y1); c.bezierCurveTo(ax, y1, bx, y2, x2, y2); return; }
    var q0x = x1 + (ax - x1) * p, q0y = y1, q1x = ax + (bx - ax) * p, q1y = y1 + (y2 - y1) * p, q2x = bx + (x2 - bx) * p, q2y = y2;
    var r0x = q0x + (q1x - q0x) * p, r0y = q0y + (q1y - q0y) * p, r1x = q1x + (q2x - q1x) * p, r1y = q1y + (q2y - q1y) * p;
    c.moveTo(x1, y1); c.bezierCurveTo(q0x, q0y, r0x, r0y, r0x + (r1x - r0x) * p, r0y + (r1y - r0y) * p);
  }
  function draw(now) {
    var v = S.view, k = Math.exp(v.lk), W = S.W, H = S.H, d = S.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cvs.width, cvs.height);
    ctx.setTransform(d * k, 0, 0, d * k, d * (W / 2 - v.cx * k), d * (H / 2 - v.cy * k));
    var lw = 1.3 / k, i, w, n, wave = S.waveAt ? now - S.waveAt : -1;
    ctx.lineWidth = lw; ctx.lineCap = 'round';
    // wires: settled grey in one batch, then drawing and green ones
    ctx.strokeStyle = '#34343a'; ctx.beginPath();
    var later = [];
    for (i = 0; i < S.wires.length; i++) {
      w = S.wires[i];
      var p = Math.min(1, (now - w.born) / 380); if (p <= 0) continue;
      if (p < 1 || (wave >= 0 && wave - w.b.flip > 0)) { later.push([w, p]); continue; }
      cubic(ctx, w.a.x + w.a.w, w.a.y + 20, w.b.x, w.b.y + 20, 1);
    }
    ctx.stroke();
    for (i = 0; i < later.length; i++) {
      w = later[i][0];
      var green = wave >= 0 && wave - w.b.flip > 0;
      ctx.strokeStyle = green ? GREEN : '#4a4a52'; ctx.beginPath(); cubic(ctx, w.a.x + w.a.w, w.a.y + 20, w.b.x, w.b.y + 20, easeOut(later[i][1])); ctx.stroke();
    }
    // nodes
    for (i = 0; i < S.nodes.length; i++) {
      n = S.nodes[i]; if (n.dom) continue;
      var a = Math.min(1, (now - n.born) / 380); if (a <= 0) continue;
      var e = easeOut(a), s = .6 + .4 * e, g = wave >= 0 ? Math.min(1, Math.max(0, (wave - n.flip) / 170)) : 0;
      if (g > 0 && g < 1) s *= 1 + .22 * Math.sin(Math.PI * g);
      var cx = n.x + n.w / 2, cy = n.y + n.h / 2, w2 = n.w * s, h2 = n.h * s, x = cx - w2 / 2, y = cy - h2 / 2;
      ctx.globalAlpha = a;
      var fresh = now - n.born < 700 && !g;
      if (n.kind === 'cluster') {
        ctx.fillStyle = g ? 'rgba(143,208,142,' + (.12 + .1 * g) + ')' : 'rgba(255,255,255,.015)'; ctx.strokeStyle = g ? GREEN : '#3e3e44';
        ctx.setLineDash([10 / k * .6, 7 / k * .6]); rr(ctx, x, y, w2, h2, 18); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
        ctx.globalAlpha = 1; continue;
      }
      ctx.fillStyle = g ? mix('#141516', GREEN, g) : '#141516';
      ctx.strokeStyle = g ? mix('#2a2c31', GREEN, g) : fresh ? '#8fb4f0' : '#2a2c31';
      rr(ctx, x, y, w2, h2, n.kind === 'mini' ? 6 : 8); ctx.fill(); ctx.stroke();
      var bar = g ? mix('#2b2d33', GREEN2, g) : '#2b2d33';
      ctx.fillStyle = bar; ctx.fillRect(x + w2 * .08, y + h2 * (n.kind === 'mini' ? .2 : .2), w2 * (n.kind === 'mini' ? .5 : .46), Math.max(1.5, h2 * .075));
      var sz = h2 * (n.kind === 'mini' ? .2 : .15), gap = sz * .5;
      for (var q = 0; q < n.sq; q++) { ctx.fillStyle = g ? mix('#2a2e35', GREEN2, g) : q < 2 ? '#2f333a' : '#23262b'; ctx.fillRect(x + w2 * .08 + q * (sz + gap), y + h2 - sz - h2 * .16, sz, sz); }
      ctx.globalAlpha = 1;
    }
  }
  function mix(a, b, t) {
    var pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
    var r = ((pa >> 16) & 255) + ((((pb >> 16) & 255) - ((pa >> 16) & 255)) * t), g = ((pa >> 8) & 255) + ((((pb >> 8) & 255) - ((pa >> 8) & 255)) * t), bl = (pa & 255) + (((pb & 255) - (pa & 255)) * t);
    return 'rgb(' + (r | 0) + ',' + (g | 0) + ',' + (bl | 0) + ')';
  }

  // ---- confetti ----
  function burst() {
    var W = S.W, H = S.H, R = Math.random;
    function add(x, y, a0, a1, n) {
      for (var i = 0; i < n; i++) {
        var a = a0 + (a1 - a0) * R(), sp = 380 + R() * 620;
        S.parts.push({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, r: R() * 6.28, vr: (R() - .5) * 14, w: 6 + R() * 6, h: 3 + R() * 4, c: COLORS[(R() * 4) | 0], t: -R() * .35, life: 2.1 + R() * .7, dr: .6 + R() * .8 });
      }
    }
    add(W / 2, H * .55, -Math.PI * .85, -Math.PI * .15, 90);
    add(10, 10, Math.PI * .05, Math.PI * .45, 70);
    add(W - 10, 10, Math.PI * .55, Math.PI * .95, 70);
  }
  function drawConf(dt) {
    var d = S.dpr; cctx.setTransform(1, 0, 0, 1, 0, 0); cctx.clearRect(0, 0, conf.width, conf.height); cctx.setTransform(d, 0, 0, d, 0, 0);
    for (var i = S.parts.length - 1; i >= 0; i--) {
      var p = S.parts[i]; p.t += dt; if (p.t < 0) continue;
      p.vy += 900 * dt; p.vx *= Math.pow(.5, dt * p.dr); p.vy *= Math.pow(.62, dt * p.dr); p.x += p.vx * dt + Math.sin(p.t * 4 + p.r) * 14 * dt; p.y += p.vy * dt; p.r += p.vr * dt;
      if (p.t > p.life) { S.parts.splice(i, 1); continue; }
      cctx.globalAlpha = Math.min(1, (p.life - p.t) / .5);
      cctx.save(); cctx.translate(p.x, p.y); cctx.rotate(p.r); cctx.scale(1, Math.abs(Math.cos(p.t * 5 + p.r))); cctx.fillStyle = p.c; cctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); cctx.restore();
    }
    cctx.globalAlpha = 1;
  }

  // ---- the one continuous camera, and the frame loop ----
  function tick(now) {
    if (!S || !S.alive) return;
    var dt = Math.min(.05, (now - (S.last || now)) / 1000); S.last = now; size();
    if (CARD && S.grow) {
      if (S.next < now - 120) S.next = now - 120;
      var gc = 0; while (now >= S.next && S.colIdx < NCOL && gc++ < 4) spawnCard(now);
      if (S.colIdx >= NCOL) { S.grow = false; S.grown = true; }
    } else if (S.grow) {
      if (S.next < now - 120) S.next = now - 120;
      var guard = 0;
      while (now >= S.next && S.count < TARGET && guard++ < 12) { spawn(now); S.i++; S.next += Math.max(S.floor, 700 * Math.pow(.832, S.i)); }
      if (S.count >= TARGET) { S.grow = false; S.grown = true; }
    }
    if (S.nodes.length) {
      var b = bounds(), pad = S.grown || S.i > 14 ? (CARD ? 22 : 34) : 70, W = S.W, H = S.H;
      var kt = Math.min(1.15, (W - 2 * pad) / (b.x1 - b.x0), (H - 2 * pad) / (b.y1 - b.y0));
      if (CARD && !S.grow && !S.grown && S.i === 0) { // card mode, first beats: stay near the app's native size and pan to the newest cards
        var kc = Math.min(.95, (W - 56) / NW), m = Math.min(3, S.nodes.length), sub;
        for (; m > 1; m--) { sub = S.nodes.slice(-m); if ((sub[m - 1].x + sub[m - 1].w - sub[0].x) * kc + 56 <= W) break; }
        sub = S.nodes.slice(-m); b = { x0: sub[0].x, x1: sub[m - 1].x + sub[m - 1].w, y0: sub[0].y, y1: sub[0].y + sub[0].h }; kt = kc;
      }
      if (CARD && (S.grow || S.grown)) { // pull back and pan with the front of the graph; it ends bigger than the card
        var u = Math.min(1, (S.colIdx - 3) / (NCOL - 3)), fk = .95 * Math.pow(KEND / .95, Math.pow(u, .8)), fr = .7 + .34 * u * u, fx = (S.colIdx - 1) * PITCH + NW;
        kt = fk; b = { x0: fx - (fr - .5) * W / fk, x1: fx - (fr - .5) * W / fk, y0: CY, y1: CY };
      }
      var a = 1 - Math.exp(-dt / (S.i > 14 ? .55 : .5)), v = S.view;
      v.cx += ((b.x0 + b.x1) / 2 - v.cx) * a; v.cy += ((b.y0 + b.y1) / 2 - v.cy) * a; v.lk += (Math.log(kt) - v.lk) * a;
      var k = Math.exp(v.lk);
      cv.setView({ x: W / 2 - v.cx * k, y: H / 2 - v.cy * k, k: k }, 0);
    }
    draw(now);
    if (S.parts.length) drawConf(dt);
    requestAnimationFrame(tick);
  }

  // first three nodes: the app's real cards
  function domNode(i, now) {
    var d = FIRST[i];
    var lines = d[2].map(function (t, l) { var a = []; for (var k = 0; k < d[3][l]; k++) a.push({ state: 'todo', place: i + 1 }); return { text: t, tickets: a }; });
    var n = U.outcomeNode({ id: d[0], title: d[1], width: NW, lines: lines, open: true });
    n.el.classList.add('wkn', 'pre');
    cv.add(n, i * (NW + 110), 0);
    var rec = { x: i * (NW + 110), y: 0, w: NW, h: n.el.offsetHeight || 150, kind: 'card', dom: true, born: now, flip: 0, node: n };
    S.nodes.push(rec); insert(rec); S.count++;
    requestAnimationFrame(function () { n.el.classList.remove('pre'); });
    return rec;
  }

  async function play(ok) {
    build(); S.floor = 25; S.minX0 = 0; S.minY = 0; S.maxX = 1; S.maxY = 1;
    var now = performance.now(); S.last = now;
    requestAnimationFrame(tick);
    setCap('One work graph.', true);
    var r1 = domNode(0, now);
    await wait(1700); if (!ok()) return;
    await setCap('Chain the next one.'); if (!ok()) return;
    var r2 = domNode(1, performance.now()); var w1 = cv.wire(r1.node, r2.node); w1.draw(1100);
    await wait(1300); if (!ok()) return;
    var r3 = domNode(2, performance.now()); var w2 = cv.wire(r2.node, r3.node); w2.draw(900);
    S.domWires = [w1, w2];
    wire(r2, r3, -1e9); S.wires.pop(); // the kit draws the first two wires
    await wait(CARD ? 2100 : 1100); if (!ok()) return;
    capOff();
    // the growth: each node sooner than the last
    for (var h = 0; h < 3; h++) S.nodes[h].h = S.nodes[h].node.el.offsetHeight;
    for (var h2 = 0; h2 < 3; h2++) S.cols[h2] = [S.nodes[h2]];
    var p3 = S.nodes[2]; S.parentOverride = p3;
    S.grow = true; S.next = performance.now();
    var first = true, orig = pickParent;
    while (!S.grown && ok()) await wait(100);
    if (!ok()) return;
    // stillness, then the green wave from the first node outward
    await wait(600); if (!ok()) return;
    var o = S.nodes[0], maxD = 1;
    S.nodes.forEach(function (n) { n.dist = CARD ? (n.x - o.x) + Math.abs(n.y - o.y) * .15 : Math.hypot(n.x - o.x, (n.y - o.y) * 1.4); if (n.dist > maxD) maxD = n.dist; });
    S.nodes.forEach(function (n) { n.flip = Math.max(0, n.dist) / maxD * (CARD ? 1500 : 1050); });
    var t0 = performance.now(); S.waveAt = t0;
    S.nodes.forEach(function (n) { if (n.dom) setTimeout(function () { n.node.el.classList.add('wkgreen'); }, n.flip); });
    S.domWires.forEach(function (w, i) { setTimeout(function () { w.el.classList.add('wkwire-done'); }, S.nodes[i + 1].flip); });
    await wait(1300); if (!ok()) return;
    if (!CARD) burst();
    S.confAt = performance.now();
    await setCap('Chain them as far as the work goes.'); if (!ok()) return;
    await wait(2700); if (!ok()) return;
    capOff(); await wait(700);
    S.alive = false;
  }

  function still() {
    build(); S.floor = 25; S.minX0 = 0; S.minY = 0; S.maxX = 1; S.maxY = 1;
    var now = 0, i;
    for (i = 0; i < 3; i++) { var r = domNode(i, now); r.node.el.classList.remove('pre'); r.node.el.classList.add('wkgreen'); }
    cv.wire(S.nodes[0].node, S.nodes[1].node).el.classList.add('wkwire-done'); cv.wire(S.nodes[1].node, S.nodes[2].node).el.classList.add('wkwire-done');
    for (i = 0; i < 3; i++) S.nodes[i].h = S.nodes[i].node.el.offsetHeight;
    for (i = 0; i < 3; i++) S.cols[i] = [S.nodes[i]];
    var g = 0; if (CARD) { while (S.colIdx < NCOL) addColumn(S.colIdx, now - 1000, 0); } else while (S.count < TARGET && g++ < 4000) { spawn(now - 1000); }
    S.nodes.forEach(function (n) { n.flip = 0; n.born = -1e6; }); S.wires.forEach(function (w) { w.born = -1e6; });
    S.waveAt = 1; var b = bounds();
    var W = S.W, H = S.H, k = Math.min(1.15, (W - 68) / (b.x1 - b.x0), (H - 68) / (b.y1 - b.y0));
    S.view = { cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, lk: Math.log(k) };
    if (CARD) { k = KEND; S.view = { cx: (NCOL - 1) * PITCH + NW - .54 * W / k, cy: CY, lk: Math.log(k) }; }
    cv.setView({ x: W / 2 - S.view.cx * k, y: H / 2 - S.view.cy * k, k: k }, 0);
    draw(1e6); setCap('Chain them as far as the work goes.', true);
  }

  // new growth starts from the third real node
  var basePick = pickParent;
  pickParent = function () { if (S.parentOverride) { var p = S.parentOverride; S.parentOverride = null; return p; } return basePick(); };

  if (reduced) { still(); if (CARD) document.addEventListener('of:story', function () { pickStory(); still(); }); return; }
  build();
  var gen = 0, live = false;
  function start() { var g = ++gen; (async function () { while (live && g === gen) { await play(function () { return live && g === gen; }); if (S && g === gen) S.alive = false; } })(); }
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) { live = true; start(); }
    else if (!e.isIntersecting) { live = false; gen++; if (S) S.alive = false; }
  }, { threshold: 0.3 }).observe(root);
  if (CARD) document.addEventListener('of:story', function () { // the demo's story changed: restart with its first cards
    pickStory(); beatTxt = null;
    if (live) { gen++; if (S) S.alive = false; setTimeout(function () { if (live) start(); }, 90); }
  });
})();
