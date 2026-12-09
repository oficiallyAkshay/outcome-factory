// No chat window: a chat is distilled into a map of outcomes, days pass, one question, done.
(function () {
  'use strict';
  var U = window.AppUI; if (!U) return;
  var reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  var VW = 1200, VH = 560, NW = 264;
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu'];
  var NODES = [
    { k: 'art', id: 'OF-1', title: 'Level art', x: 14, y: 222, lines: ['All 12 levels drawn from your sketch', 'Each level looks like your page'], n: [3, 3] },
    { k: 'build', id: 'OF-2', title: 'Build the levels', x: 316, y: 104, lines: ['Every level can be played', 'A level opens in under 2 seconds'], n: [4, 4] },
    { k: 'play', id: 'OF-3', title: 'Playtest', x: 618, y: 104, lines: ['It runs 30 minutes without a crash', 'Every jump feels right'], n: [3, 4] },
    { k: 'store', id: 'OF-4', title: 'Store page', x: 316, y: 340, lines: ['A name, words and 5 pictures are ready', 'The pictures match the game'], n: [3, 3] },
    { k: 'apple', id: 'OF-5', title: 'Send to Apple', x: 922, y: 222, lines: ['The game is sent to Apple', 'Apple says yes'], n: [4, 4] }
  ];
  var WIRES = [['art', 'build'], ['art', 'store'], ['build', 'play'], ['play', 'apple'], ['store', 'apple']];
  var REAL = { 2: ['u', 'Is it done yet?'], 5: ['a', 'Still working on it…'], 9: ['u', 'Sorry, I lost track. Where were we?'], 13: ['u', 'Can you paste that again?'], 17: ['a', 'Still working on it…'], 21: ['u', 'Is it done yet?'] };
  var CAPS = ['The same work. One look.', 'It goes on. You are somewhere else.', 'It calls you only when it needs you.', 'Four days. One question. No chat.', 'The work is a map, not a chat. It calls you only when it needs you.'];

  function qcard() {
    return U.question({ kind: 'single', as: 'node', id: 'OF-4', title: 'Which picture should lead the store page?', pos: { n: 1, of: 1 },
      choices: [{ key: 'A', label: 'The summit at sunrise', detail: 'The biggest moment of the climb. It reads well even when small.' }, { key: 'B', label: 'A jump in mid-air', detail: 'Shows the game being played, but it is busier.' }], suggestion: 'A' });
  }

  function init(root) {
    var fit = el('div', 'ncfit'), stage = el('div', 'ncstage'), cap = el('p', 'nccap');
    U.stage(stage); stage.style.width = VW + 'px'; stage.style.height = VH + 'px';
    fit.appendChild(stage); root.appendChild(fit); root.appendChild(cap);
    var scale = 1;
    function size() { scale = Math.min(1, (root.clientWidth || VW) / VW); stage.style.transform = 'scale(' + scale + ')'; fit.style.height = (VH * scale) + 'px'; }
    size(); window.addEventListener('resize', size);
    var M, cv, tb, nodes, day, gen = 0, live = false;

    function setCap(t, instant) {
      if (instant) { cap.textContent = t; return; }
      cap.classList.add('off');
      setTimeout(function () { cap.textContent = t; cap.classList.remove('off'); }, 280);
    }
    function bits(showAll) {
      var d = 0, r = 0, n = 0;
      Object.keys(M).forEach(function (k) { if (nodes[k].shown) n++; M[k].forEach(function (l) { l.forEach(function (s) { if (s === 'done') d++; if (s === 'running') r++; }); }); });
      var b = [n + (n === 1 ? ' outcome' : ' outcomes')];
      if (showAll) b.push(d + ' of 35 tickets done', r + ' running');
      tb.setBits(b);
    }
    function build() {
      stage.textContent = ''; M = {}; nodes = {};
      cv = U.canvas({ width: VW, height: VH, view: { x: 0, y: 0, k: 1 } });
      cv.el.classList.add('nccv'); stage.appendChild(cv.el);
      tb = cv.toolbar({ title: 'Games', bits: [], workstream: { label: 'Games', count: 5 } }); tb.title.style.opacity = reduced ? 1 : 0; tb.title.style.transition = 'opacity .5s';
      NODES.forEach(function (d) {
        M[d.k] = d.n.map(function (c, li) { var a = []; for (var i = 0; i < c; i++) a.push('todo'); return a; });
        var n = U.outcomeNode({ id: d.id, title: d.title, width: NW, lines: d.lines.map(function (t, li) { return { text: t, tickets: M[d.k][li].slice() }; }) });
        n.setOpen(true); n.d = d; n.shown = false;
        cv.add(n, d.x, d.y); n.el.style.opacity = 0; nodes[d.k] = n;
      });
      day = el('div', 'ncday'); DAYS.forEach(function (d) { day.appendChild(el('span', null, d)); }); stage.appendChild(day);
    }
    function setDay(i) { [].forEach.call(day.children, function (s, j) { s.className = j < i ? 'past' : j === i ? 'now' : ''; }); }
    function T(k, li, ti, s) { M[k][li][ti] = s; nodes[k].setLineTicket(li, ti, s); bits(true); }
    function met(k, li) { nodes[k].setLine(li, { text: nodes[k].d.lines[li], met: true, tickets: M[k][li].slice() }); }
    function showNode(k, anim) {
      var n = nodes[k]; n.shown = true; n.el.style.opacity = 1;
      if (anim && n.el.animate) n.el.animate([{ opacity: 0, transform: 'scale(.9)' }, { opacity: 1, transform: 'none' }], { duration: 450, easing: 'cubic-bezier(.2,.8,.2,1)' });
      WIRES.forEach(function (w) { if (nodes[w[0]].shown && nodes[w[1]].shown && (w[0] === k || w[1] === k)) cv.wire(nodes[w[0]], nodes[w[1]], { draw: anim ? 600 : 0 }); });
      bits(false);
    }

    // ---- the chat
    function chatDOM() {
      var W = 760, win = el('div', 'ncwin'); win.style.cssText = 'left:' + (VW - W) / 2 + 'px;top:26px;width:' + W + 'px;height:' + (VH - 52) + 'px';
      var head = el('div', 'nchead'), x = el('button', 'ncx'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.appendChild(U.icon('x', 14));
      var watch = el('span', 'ncwatch', 'You, watching: 2 h 52 min');
      head.appendChild(el('b', null, 'Chat')); head.appendChild(watch); head.appendChild(x);
      var body = el('div', 'ncbody'), track = el('div', 'nctrack'); body.appendChild(track);
      var s = 7, rnd = function () { s = (s * 9301 + 49297) % 233280; return s / 233280; };
      for (var i = 0; i < 70; i++) {
        var u = REAL[i] ? REAL[i][0] === 'u' : rnd() < .4, row = el('div', 'ncrow ' + (u ? 'u' : 'a'));
        if (REAL[i]) row.appendChild(el('span', 'ncl nctxt', REAL[i][1]));
        else if (u) { var b = el('i', 'ncl ncbar'); b.style.width = (120 + rnd() * 240) + 'px'; row.appendChild(b); }
        else { var c = 2 + Math.floor(rnd() * 3); for (var j = 0; j < c; j++) { var bb = el('i', 'ncl ncbar'); bb.style.width = (j === c - 1 ? 30 + rnd() * 40 : 82 + rnd() * 16) + '%'; row.appendChild(bb); } }
        track.appendChild(row);
      }
      var foot = el('div', 'ncfoot'), box = el('div', 'ncbox'); box.appendChild(el('span', null, 'Type to keep it going…')); box.appendChild(el('i')); foot.appendChild(box);
      win.appendChild(head); win.appendChild(body); win.appendChild(foot); stage.appendChild(win);
      return { win: win, x: x, watch: watch, body: body, track: track };
    }
    function collect(c) {
      var sr = stage.getBoundingClientRect(), br = c.body.getBoundingClientRect(), out = [];
      c.track.querySelectorAll('.ncl').forEach(function (n) {
        var r = n.getBoundingClientRect();
        if (r.top < br.top || r.bottom > br.bottom) return;
        out.push({ src: n, x: (r.left - sr.left) / scale, y: (r.top - sr.top) / scale, w: r.width / scale, h: r.height / scale });
      });
      return out;
    }
    function nodeRect(n) { var sr = stage.getBoundingClientRect(), r = n.el.getBoundingClientRect(); return { x: (r.left - sr.left) / scale, y: (r.top - sr.top) / scale, w: r.width / scale, h: r.height / scale }; }

    function fly(items, fx, baseDelay, tg, firstSeen) {
      items.forEach(function (it, i) {
        var delay = baseDelay + i * 20, tk = tg(i), tr = nodeRect(nodes[tk]);
        var tx = tr.x + 24 + Math.random() * (tr.w - 48), ty = tr.y + 20 + Math.random() * 40;
        var sx = Math.min(1, (28 + Math.random() * 30) / it.w), sy = Math.min(1, 4 / it.h);
        var o = el('div', 'ncp'), p = el('div', 'ncpi'), cl = it.src.cloneNode(true);
        o.style.cssText = 'width:' + it.w + 'px;height:' + it.h + 'px;transform:translateX(' + it.x + 'px)';
        p.style.cssText = 'width:' + it.w + 'px;height:' + it.h + 'px;transform:translateY(' + it.y + 'px);transform-origin:0 0';
        p.appendChild(cl); o.appendChild(p); fx.appendChild(o);
        var dx = tx - it.w * sx / 2, dy = ty - it.h * sy / 2, dur = 760;
        o.animate([{ transform: 'translateX(' + it.x + 'px)' }, { transform: 'translateX(' + dx + 'px)' }], { duration: dur, delay: delay, easing: 'cubic-bezier(.5,0,.25,1)', fill: 'both' });
        var a = p.animate([{ transform: 'translateY(' + it.y + 'px) scale(1,1)', opacity: 1 }, { transform: 'translateY(' + dy + 'px) scale(' + sx + ',' + sy + ')', opacity: 1, offset: .88 }, { transform: 'translateY(' + dy + 'px) scale(' + sx + ',' + sy + ')', opacity: 0 }], { duration: dur, delay: delay, easing: 'cubic-bezier(.2,.6,.3,1)', fill: 'both' });
        a.onfinish = function () { o.remove(); };
        if (!firstSeen[tk] || firstSeen[tk] > delay) firstSeen[tk] = delay;
      });
    }

    function stillState() {
      build(); cv.el.classList.add('on'); day.classList.add('on'); setDay(3);
      NODES.forEach(function (d) { showNode(d.k, false); });
      T('art', 0, 0, 'done'); [0, 1, 2].forEach(function (i) { M.art[0][i] = 'done'; M.art[1][i] = 'done'; nodes.art.setLineTicket(0, i, 'done'); nodes.art.setLineTicket(1, i, 'done'); });
      for (var i = 0; i < 4; i++) { M.build[0][i] = 'done'; nodes.build.setLineTicket(0, i, 'done'); }
      [0, 1, 2].forEach(function (i) { M.store[0][i] = 'done'; nodes.store.setLineTicket(0, i, 'done'); });
      [0, 1].forEach(function (i) { M.build[1][i] = 'running'; nodes.build.setLineTicket(1, i, 'running'); M.play[0][i] = 'running'; nodes.play.setLineTicket(0, i, 'running'); });
      M.store[1][0] = 'question'; nodes.store.setLineTicket(1, 0, 'question'); nodes.store.setQuestionPill(1);
      bits(true); tb.setNeeds(1);
      cv.askNode(nodes.store, qcard(), { dx: 70 }); cv.setView({ x: 0, y: -120, k: 1 }, 0);
      setCap(CAPS[4], true);
    }

    async function play(ok) {
      while (ok()) {
        build(); setCap('', true);
        var c = chatDOM(), t0 = performance.now(), D = 2400, pos = 0;
        await new Promise(function (res) {
          (function fr() {
            if (!ok()) return res();
            var t = (performance.now() - t0) / 1000; if (t * 1000 >= D) return res();
            pos = 380 * t + 450 * t * t; c.track.style.transform = 'translate3d(0,' + (-pos) + 'px,0)';
            var mn = 52 + Math.floor(8 * t / (D / 1000)); c.watch.textContent = 'You, watching: ' + (mn >= 60 ? '3 h' : '2 h ' + mn + ' min');
            requestAnimationFrame(fr);
          })();
        });
        if (!ok()) return;
        // distill: two waves of lines fly into five cards
        var fx = el('div', 'ncfx'); stage.appendChild(fx);
        var w1 = collect(c); var bh = c.body.clientHeight;
        c.track.style.transform = 'translate3d(0,' + (-(pos + bh)) + 'px,0)'; var w2 = collect(c);
        c.track.style.visibility = 'hidden';
        var N = w1.length + w2.length, tg = function (i) { return NODES[Math.min(4, Math.floor(i * 5 / N))].k; };
        var seen = {}, all = w1.concat(w2);
        fly(w1, fx, 0, tg, seen);
        var off = w1.length; var tg2 = function (i) { return tg(i + off); };
        fly(w2, fx, 480, tg2, seen);
        cv.el.classList.add('on'); day.classList.add('on'); 
        NODES.forEach(function (d) { setTimeout(function () { if (ok()) showNode(d.k, true); }, (seen[d.k] || 0) + 600); });
        await wait(700); if (!ok()) return; c.win.classList.add('ghost');
        await wait(1400); if (!ok()) return; c.x.classList.add('press');
        await wait(260); c.win.classList.add('gone'); setCap(CAPS[0]);
        await wait(700); if (!ok()) return;
        fx.remove(); c.win.remove(); tb.title.style.opacity = 1; bits(true); setDay(0);
        [0, 1].forEach(function (i) { T('art', 0, i, 'running'); });
        // time passes
        setCap(CAPS[1]);
        var ev = [
          [0, function () { setDay(0); }], [350, function () { T('art', 0, 0, 'done'); }], [600, function () { T('art', 0, 1, 'done'); T('art', 0, 2, 'running'); }],
          [850, function () { T('art', 0, 2, 'done'); met('art', 0); T('art', 1, 0, 'running'); T('art', 1, 1, 'running'); }],
          [1050, function () { setDay(1); }], [1300, function () { T('art', 1, 0, 'done'); T('build', 0, 0, 'running'); T('build', 0, 1, 'running'); }],
          [1550, function () { T('art', 1, 1, 'done'); T('art', 1, 2, 'running'); }],
          [1800, function () { T('art', 1, 2, 'done'); met('art', 1); nodes.art.setBadge('review'); }],
          [2050, function () { setDay(2); nodes.art.setBadge(null); nodes.art.setReached('Reached Tue'); T('build', 0, 0, 'done'); T('build', 0, 1, 'done'); T('build', 0, 2, 'running'); T('build', 0, 3, 'running'); }],
          [2300, function () { T('store', 0, 0, 'running'); T('store', 0, 1, 'running'); }],
          [2500, function () { T('build', 0, 2, 'done'); T('build', 0, 3, 'done'); met('build', 0); T('build', 1, 0, 'running'); T('build', 1, 1, 'running'); }],
          [2700, function () { T('store', 0, 0, 'done'); T('store', 0, 1, 'done'); T('store', 0, 2, 'running'); T('play', 0, 0, 'running'); T('play', 0, 1, 'running'); }],
          [2950, function () { T('store', 0, 2, 'done'); met('store', 0); }],
          [3100, function () { setDay(3); }]
        ];
        var s0 = performance.now();
        for (var i = 0; i < ev.length; i++) { var w = ev[i][0] - (performance.now() - s0); if (w > 0) await wait(w); if (!ok()) return; ev[i][1](); }
        await wait(800); if (!ok()) return;
        // the call
        setCap(CAPS[2]);
        T('store', 1, 0, 'question'); nodes.store.setQuestionPill(1); tb.setNeeds(1);
        await wait(900); if (!ok()) return;
        var q = qcard(), box = cv.askNode(nodes.store, q, { dx: 70 }); cv.setView({ x: 0, y: -110, k: 1 }, 700);
        await wait(1500); if (!ok()) return; q.pick('A');
        await wait(700); if (!ok()) return; q.pressSend();
        await wait(500); if (!ok()) return;
        box.close(); cv.setView({ x: 0, y: 0, k: 1 }, 600);
        T('store', 1, 0, 'done'); T('store', 1, 1, 'running'); nodes.store.setQuestionPill(0); tb.setNeeds(0);
        setCap(CAPS[3]);
        await wait(3400); if (!ok()) return;
        setCap('');
        await wait(500);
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
