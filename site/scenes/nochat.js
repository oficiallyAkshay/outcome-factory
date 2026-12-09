// No chat window: one chat stalls, six chats to babysit, each chat becomes one card on a map, one question, the rest never stops.
(function () {
  'use strict';
  var U = window.AppUI; if (!U) return;
  var reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  var VW = 1200, VH = 560, NW = 264;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var NODES = [
    { k: 'art', id: 'OF-1', title: 'Level art', x: 14, y: 222, lines: ['All 12 levels drawn from your sketch', 'Each level looks like your page'], n: [3, 3] },
    { k: 'build', id: 'OF-2', title: 'Build the levels', x: 316, y: 100, lines: ['Every level can be played', 'A level opens in under 2 seconds'], n: [4, 4] },
    { k: 'play', id: 'OF-3', title: 'Playtest', x: 618, y: 100, lines: ['It runs 30 minutes without a crash', 'Every jump feels right'], n: [3, 4] },
    { k: 'store', id: 'OF-4', title: 'Store page', x: 316, y: 340, lines: ['A name, words and 5 pictures are ready', 'The pictures match the game'], n: [3, 3] },
    { k: 'trailer', id: 'OF-5', title: 'Trailer', x: 618, y: 340, lines: ['A 30 second trailer is cut', 'It shows the best 3 levels'], n: [3, 3] },
    { k: 'apple', id: 'OF-6', title: 'Send to Apple', x: 922, y: 222, lines: ['The game is sent to Apple', 'Apple says yes'], n: [4, 4] }
  ];
  var WIRES = [['art', 'build'], ['art', 'store'], ['build', 'play'], ['store', 'trailer'], ['play', 'apple'], ['trailer', 'apple']];
  var TOTAL = 41;
  var CAPS = ['One chat. It stops every time it needs you.', 'Six pieces of work. Six chats to babysit.', 'Same work. Each chat is now one card.', 'It asks only when it needs you. Nothing else waits.', 'No chat. One map. It calls you.', 'The work is a map, not a chat. It calls you only when it needs you.'];
  var QTITLE = 'Which picture leads the store page?';
  var CELL = { w: 372, h: 232, gx: 14, gy: 14, x0: 28, y0: 60 };
  function cellPos(i) { return { x: CELL.x0 + (i % 3) * (CELL.w + CELL.gx), y: CELL.y0 + Math.floor(i / 3) * (CELL.h + CELL.gy) }; }
  var REALMAIN = { 2: ['u', 'Is it done yet?'], 5: ['a', 'Still working on it…'], 9: ['u', 'Sorry, I lost track. Where were we?'], 13: ['u', 'Can you paste that again?'], 17: ['a', 'Still working on it…'] };

  function qcard() {
    return U.question({ kind: 'single', as: 'node', id: 'OF-4', title: QTITLE, pos: { n: 1, of: 1 },
      choices: [{ key: 'A', label: 'The summit at sunrise', detail: 'The biggest moment of the climb. It reads well even when small.' }, { key: 'B', label: 'A jump in mid-air', detail: 'Shows the game being played, but it is busier.' }], suggestion: 'A' });
  }

  function init(root) {
    var fit = el('div', 'ncfit'), stage = el('div', 'ncstage'), cap = el('p', 'nccap');
    U.stage(stage); stage.style.width = VW + 'px'; stage.style.height = VH + 'px';
    fit.appendChild(stage); root.appendChild(fit); root.appendChild(cap);
    var scale = 1;
    function size() { scale = Math.min(1, (root.clientWidth || VW) / VW); stage.style.transform = 'scale(' + scale + ')'; fit.style.height = (VH * scale) + 'px'; }
    size(); window.addEventListener('resize', size);
    var M, cv, tb, nodes, chats, gen = 0, live = false;

    function setCap(t, instant) {
      if (instant) { cap.textContent = t; return; }
      cap.classList.add('off'); setTimeout(function () { cap.textContent = t; cap.classList.remove('off'); }, 280);
    }
    function bits(all) {
      var d = 0, r = 0, n = 0;
      Object.keys(M).forEach(function (k) { if (nodes[k].shown) n++; M[k].forEach(function (l) { l.forEach(function (s) { if (s === 'done') d++; if (s === 'running') r++; }); }); });
      var b = [n + (n === 1 ? ' outcome' : ' outcomes')];
      if (all) b.push(d + ' of ' + TOTAL + ' tickets done', r + ' running');
      tb.setBits(b);
    }
    function buildMap() {
      M = {}; nodes = {};
      cv = U.canvas({ width: VW, height: VH, view: { x: 0, y: 0, k: 1 } });
      cv.el.classList.add('nccv'); stage.appendChild(cv.el);
      tb = cv.toolbar({ title: 'Games', bits: [], workstream: { label: 'Games', count: 6 } });
      tb.title.style.opacity = reduced ? 1 : 0; tb.title.style.transition = 'opacity .5s';
      NODES.forEach(function (d) {
        M[d.k] = d.n.map(function (c) { var a = []; for (var i = 0; i < c; i++) a.push('todo'); return a; });
        var n = U.outcomeNode({ id: d.id, title: d.title, width: NW, lines: d.lines.map(function (t, li) { return { text: t, tickets: M[d.k][li].slice() }; }) });
        n.setOpen(true); n.d = d; n.shown = false;
        cv.add(n, d.x, d.y); n.el.style.opacity = 0; nodes[d.k] = n;
      });
    }
    function T(k, li, ti, s) { M[k][li][ti] = s; nodes[k].setLineTicket(li, ti, s); bits(true); }
    function TT(k, li, arr, s) { arr.forEach(function (i) { T(k, li, i, s); }); }
    function met(k, li) { nodes[k].setLine(li, { text: nodes[k].d.lines[li], met: true, tickets: M[k][li].slice() }); }
    function showNode(k, anim) {
      var n = nodes[k]; n.shown = true; n.el.style.opacity = 1;
      if (anim && n.el.animate) n.el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 450, easing: 'ease-out' });
      WIRES.forEach(function (w) { if (nodes[w[0]].shown && nodes[w[1]].shown && (w[0] === k || w[1] === k)) cv.wire(nodes[w[0]], nodes[w[1]], { draw: anim ? 700 : 0 }); });
      bits(false);
    }
    function nodeRect(n) { var sr = stage.getBoundingClientRect(), r = n.el.getBoundingClientRect(); return { x: (r.left - sr.left) / scale, y: (r.top - sr.top) / scale, w: r.width / scale, h: r.height / scale }; }

    // ---- chats
    function mkChat(title, o) {
      var c = { pos: 0, v: o.v, frozen: false, alive: true };
      var win = el('div', 'ncwin' + (o.sm ? ' sm' : '')); win.style.cssText = 'left:' + o.x + 'px;top:' + o.y + 'px;width:' + o.w + 'px;height:' + o.h + 'px';
      var head = el('div', 'nchead'), x = el('button', 'ncx'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.appendChild(U.icon('x', 14));
      var b = el('b', null, title); head.appendChild(b);
      var watch = el('span', 'ncwatch', 'You, watching: 3 h'); head.appendChild(watch); head.appendChild(x);
      var body = el('div', 'ncbody'), track = el('div', 'nctrack'); body.appendChild(track);
      var s = o.seed || 7, rnd = function () { s = (s * 9301 + 49297) % 233280; return s / 233280; };
      var real = o.real || {};
      for (var i = 0; i < (o.rows || 40); i++) {
        var u = real[i] ? real[i][0] === 'u' : rnd() < .4, row = el('div', 'ncrow ' + (u ? 'u' : 'a'));
        if (real[i]) row.appendChild(el('span', 'ncl nctxt', real[i][1]));
        else if (u) { var bb = el('i', 'ncl ncbar'); bb.style.width = (30 + rnd() * 35) + '%'; row.appendChild(bb); }
        else { var n = 2 + Math.floor(rnd() * 3); for (var j = 0; j < n; j++) { var q = el('i', 'ncl ncbar'); q.style.width = (j === n - 1 ? 25 + rnd() * 25 : 80 + rnd() * 16) + '%'; row.appendChild(q); } }
        track.appendChild(row);
      }
      var sq = el('div', 'ncsq'); sq.appendChild(el('b')); sq.firstChild.style.width = '80%'; sq.appendChild(el('b')); sq.lastChild.style.width = '55%'; body.appendChild(sq);
      var foot = el('div', 'ncfoot'), box = el('div', 'ncbox'); box.appendChild(el('span', null, 'Type to keep it going…')); box.appendChild(el('i')); foot.appendChild(box);
      win.appendChild(head); win.appendChild(body); win.appendChild(foot); stage.appendChild(win);
      c.win = win; c.head = head; c.title = b; c.body = body; c.track = track; c.sq = sq; c.x = x;
      chats.push(c); return c;
    }
    function flag(c, on) {
      var f = c.head.querySelector('.ncflag');
      if (on && !f) { f = el('span', 'ncflag'); f.appendChild(el('i')); f.appendChild(document.createTextNode('Waiting for you')); c.head.insertBefore(f, c.x); c.frozen = true; }
      if (!on && f) { f.remove(); c.frozen = false; }
    }
    function ticker(live) {
      var last = performance.now();
      (function fr(now) {
        if (!live()) return;
        var dt = Math.min(.05, (now - last) / 1000); last = now;
        chats.forEach(function (c) { if (c.alive && !c.frozen) { c.pos += c.v * dt; c.track.style.transform = 'translate3d(0,' + (-c.pos) + 'px,0)'; } });
        requestAnimationFrame(fr);
      })(last);
    }
    function squares(c, d) {
      var u = el('u'); for (var i = 0; i < d.n[0] + d.n[1]; i++) u.appendChild(el('i')); c.sq.appendChild(u);
    }

    function stillState() {
      stage.textContent = ''; chats = []; buildMap(); cv.el.classList.add('on'); tb.title.style.opacity = 1;
      NODES.forEach(function (d) { showNode(d.k, false); });
      var dn = { art: [[0, 1, 2], [0, 1, 2]], build: [[0, 1, 2, 3], []], store: [[0, 1, 2], []], trailer: [[0, 1, 2], []] };
      Object.keys(dn).forEach(function (k) { dn[k].forEach(function (a, li) { a.forEach(function (i) { M[k][li][i] = 'done'; nodes[k].setLineTicket(li, i, 'done'); }); }); });
      TT('build', 1, [0, 1], 'running'); TT('play', 0, [0, 1], 'running');
      M.store[1][0] = 'question'; nodes.store.setLineTicket(1, 0, 'question'); nodes.store.setQuestionPill(1); bits(true); tb.setNeeds(1);
      cv.askNode(nodes.store, qcard(), { dx: 70 }); cv.setView({ x: 0, y: -110, k: 1 }, 0);
      setCap(CAPS[5], true);
    }

    async function play(ok) {
      while (ok()) {
        var it = { on: true }, alive = function () { return ok() && it.on; };
        stage.textContent = ''; chats = []; buildMap(); setCap('', true);
        var cur = el('div', 'nccur'); cur.innerHTML = ''; var NS = 'http://www.w3.org/2000/svg', sv = document.createElementNS(NS, 'svg'), pa = document.createElementNS(NS, 'path');
        sv.setAttribute('viewBox', '0 0 22 22'); pa.setAttribute('d', 'M3 2 L3 17 L7.2 13.2 L10 19.5 L12.6 18.4 L9.9 12.3 L15.5 12.3 Z'); pa.setAttribute('fill', '#fff'); pa.setAttribute('stroke', '#000'); pa.setAttribute('stroke-width', '1.4'); pa.setAttribute('stroke-linejoin', 'round');
        sv.appendChild(pa); cur.appendChild(sv); stage.appendChild(cur);
        var old = el('div', 'ncold', 'The old way'); stage.appendChild(old);

        // 1. one chat, it stalls
        var main = mkChat('Chat', { x: 220, y: 30, w: 760, h: 500, v: 380, rows: 90, seed: 7, real: REALMAIN });
        ticker(alive);
        await wait(1700); if (!alive()) return;
        main.frozen = true; setCap(CAPS[0]);
        var wb = el('div', 'ncwait'); wb.appendChild(el('p', null, 'Waiting for you: ' + QTITLE.toLowerCase().replace('which', 'which') + ''));
        wb.firstChild.textContent = 'Waiting for you: which picture leads the store page?';
        var ops = el('div', 'ncopts'), bA = el('button', 'ncopt', 'The summit at sunrise'), bB = el('button', 'ncopt', 'A jump in mid-air'); bA.type = bB.type = 'button';
        ops.appendChild(bA); ops.appendChild(bB); wb.appendChild(ops); main.body.appendChild(wb);
        await wait(1300); if (!alive()) return;
        var sr = stage.getBoundingClientRect(), br = bA.getBoundingClientRect();
        var tx = (br.left - sr.left) / scale + 40, ty = (br.top - sr.top) / scale + 14;
        cur.style.opacity = 1;
        cur.animate([{ transform: 'translate(' + (VW - 140) + 'px,' + (VH - 40) + 'px)' }, { transform: 'translate(' + tx + 'px,' + ty + 'px)' }], { duration: 950, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
        await wait(1050); if (!alive()) return;
        bA.classList.add('press'); await wait(260); wb.remove(); main.v = 520; main.frozen = false; cur.style.opacity = 0;
        await wait(500); if (!alive()) return;

        // 2. six chats
        var cells = NODES.map(function (d, i) { return i === 3 ? main : null; });
        main.win.classList.add('mv', 'sm'); var p3 = cellPos(3);
        main.win.style.cssText = 'left:' + p3.x + 'px;top:' + p3.y + 'px;width:' + CELL.w + 'px;height:' + CELL.h + 'px';
        main.title.textContent = 'Store page';
        NODES.forEach(function (d, i) {
          if (i === 3) return;
          var p = cellPos(i), c = mkChat(d.title, { x: p.x, y: p.y, w: CELL.w, h: CELL.h, v: 120 + i * 23, rows: 50, seed: 11 + i * 7, sm: true, real: i % 2 ? { 3: ['u', 'Is it done yet?'], 8: ['a', 'Still working on it…'] } : { 4: ['u', 'Can you paste that again?'], 10: ['a', 'Still working on it…'] } });
          c.win.classList.add('pre', 'mv'); cells[i] = c;
          setTimeout(function () { c.win.classList.remove('pre'); }, 250 + i * 110);
        });
        main.v = 190; old.classList.add('on'); setCap(CAPS[1]);
        await wait(1500); if (!alive()) return;
        flag(cells[2], true);
        await wait(1700); if (!alive()) return;
        flag(cells[2], false); flag(cells[4], true);
        await wait(1100); if (!alive()) return;
        flag(cells[4], false);
        await wait(100); if (!alive()) return;

        // 3. each chat becomes a card
        old.classList.remove('on'); setCap(CAPS[2]); cv.el.classList.add('on');
        cells.forEach(function (c, i) {
          var d = NODES[i], n = nodes[d.k], r = nodeRect(n), p = cellPos(i);
          setTimeout(function () {
            if (!alive()) return;
            c.win.classList.add('mv', 'comp', 'sm'); squares(c, d); flag(c, false);
            c.win.style.left = (p.x + CELL.w / 2 - r.w / 2) + 'px'; c.win.style.top = (p.y + CELL.h / 2 - r.h / 2) + 'px'; c.win.style.width = r.w + 'px'; c.win.style.height = r.h + 'px';
            setTimeout(function () {
              if (!alive()) return;
              c.win.style.left = r.x + 'px'; c.win.style.top = r.y + 'px';
              setTimeout(function () { if (!alive()) return; showNode(d.k, true); c.win.classList.add('gone'); setTimeout(function () { c.alive = false; c.win.remove(); }, 480); }, 750);
            }, 750);
          }, i * 130);
        });
        await wait(2700); if (!alive()) return;
        tb.title.style.opacity = 1; bits(true);
        await wait(500); if (!alive()) return;

        // 4. work goes on, one question, nothing else waits
        TT('art', 0, [0, 1], 'running'); TT('trailer', 0, [0], 'running');
        var ev = [
          [350, function () { TT('art', 0, [0, 1], 'done'); T('art', 0, 2, 'running'); }],
          [750, function () { T('art', 0, 2, 'done'); met('art', 0); TT('art', 1, [0, 1], 'running'); TT('build', 0, [0, 1], 'running'); }],
          [1200, function () { TT('art', 1, [0, 1], 'done'); T('art', 1, 2, 'running'); TT('store', 0, [0, 1], 'running'); }],
          [1650, function () { T('art', 1, 2, 'done'); met('art', 1); nodes.art.setReached('Reached'); TT('build', 0, [0, 1], 'done'); TT('build', 0, [2, 3], 'running'); TT('store', 0, [0, 1], 'done'); T('store', 0, 2, 'running'); }],
          [2100, function () { T('store', 0, 2, 'done'); met('store', 0); T('trailer', 0, 0, 'done'); TT('trailer', 0, [1, 2], 'running'); setCap(CAPS[3]); T('store', 1, 0, 'question'); nodes.store.setQuestionPill(1); tb.setNeeds(1); }]
        ];
        var s0 = performance.now();
        for (var i = 0; i < ev.length; i++) { var w = ev[i][0] - (performance.now() - s0); if (w > 0) await wait(w); if (!alive()) return; ev[i][1](); }
        await wait(400); if (!alive()) return;
        var q = qcard(), box = cv.askNode(nodes.store, q, { dx: 70 }); cv.setView({ x: 0, y: -110, k: 1 }, 700);
        await wait(600); if (!alive()) return;
        TT('build', 0, [2, 3], 'done'); met('build', 0); TT('build', 1, [0, 1], 'running'); TT('trailer', 0, [1, 2], 'done'); met('trailer', 0); TT('play', 0, [0, 1], 'running');
        await wait(800); if (!alive()) return; q.pick('A');
        await wait(600); if (!alive()) return; q.pressSend();
        await wait(500); if (!alive()) return;
        box.close(); cv.setView({ x: 0, y: 0, k: 1 }, 600);
        T('store', 1, 0, 'done'); T('store', 1, 1, 'running'); nodes.store.setQuestionPill(0); tb.setNeeds(0);
        await wait(900); if (!alive()) return;
        TT('build', 1, [0, 1], 'done'); TT('build', 1, [2, 3], 'running'); TT('play', 0, [0, 1], 'done'); T('play', 0, 2, 'running'); TT('trailer', 1, [0, 1], 'running');
        await wait(1200); if (!alive()) return;
        TT('store', 1, [1], 'done'); T('store', 1, 2, 'running'); TT('play', 0, [2], 'done'); met('play', 0);

        // 5. calm map
        setCap(CAPS[4]);
        await wait(2800); if (!alive()) return;
        setCap(''); it.on = false;
        await wait(600);
      }
    }

    if (reduced) { stillState(); return; }
    new IntersectionObserver(function (es) {
      var e = es[0];
      if (e.isIntersecting && !live) { live = true; var g = ++gen; play(function () { return live && g === gen; }); }
      else if (!e.isIntersecting) live = false;
    }, { threshold: 0.3 }).observe(root);
  }
  [].forEach.call(document.querySelectorAll('.nochat'), init);
})();
