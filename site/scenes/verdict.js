(function () {
  'use strict';
  var U = window.AppUI, root = document.querySelector('.verdict');
  if (!U || !root) return;
  var reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }
  var W = 1200, H = 640, CARD = { x: 40, y: 120 }, TK = [{ x: 520, y: 400 }, { x: 520, y: 510 }], QP = { x: 770, y: 56 };

  var box = el('div', 'vdbox appui'), sc = el('div', 'vdscale'), turn = el('div', 'vdturn'), turnTxt = el('span', null, 'Turn 1'), cap = el('p', 'vdcap');
  turn.appendChild(el('i')); turn.appendChild(turnTxt);
  sc.style.width = W + 'px'; sc.style.height = H + 'px';
  box.appendChild(sc); box.appendChild(turn); root.appendChild(box); root.appendChild(cap);
  var s = 1;
  function fit() {
    var cw = box.clientWidth || W; s = Math.min(1, cw / W);
    sc.style.transform = 'scale(' + s + ')'; box.style.height = Math.round(H * s) + 'px';
  }
  fit();
  if (window.ResizeObserver) new ResizeObserver(fit).observe(box);

  var S = null;
  function setTurn(n) { turnTxt.textContent = 'Turn ' + n; turnTxt.classList.remove('vdflip'); void turnTxt.offsetWidth; if (!reduced) turnTxt.classList.add('vdflip'); }
  var capT = 0;
  function setCap(t, now) {
    clearTimeout(capT);
    if (now || reduced) { cap.textContent = t; cap.style.opacity = 1; return; }
    cap.style.opacity = 0; capT = setTimeout(function () { cap.textContent = t; cap.style.opacity = 1; }, 230);
  }

  function build() {
    sc.textContent = '';
    var cv = U.canvas({ width: W, height: H }); cv.el.classList.add('vdcanvas'); sc.appendChild(cv.el);
    var n = U.outcomeNode({
      id: 'OF-40', title: 'The Climb is live on the App Store', width: 420, stage: 'live', running: true, open: true,
      lines: [{ text: 'The game plays start to end', tickets: ['d', 'd', 'd', 'r'] }, { text: 'The store page is approved by Apple' }, { text: 'Twenty players finished level one' }]
    });
    cv.add(n, CARD.x, CARD.y);
    var scan = el('div', 'vdscan'); n.el.appendChild(scan);
    S = { cv: cv, n: n, scan: scan, ev: null, extra: [], words: ['', '', ''] };
    // The kit's line has only "No ticket yet" / "Met at review" in the state slot; write our own word in the same element.
    S.sync = function () {
      var rs = n.oc.querySelectorAll('.oc-row');
      for (var i = 0; i < 3; i++) {
        var no = rs[i] && rs[i].querySelector('.oc-none');
        if (!no) continue;
        var w = S.words[i];
        if (no.textContent !== w) no.textContent = w;
        if (no.dataset.w !== w) no.dataset.w = w;
        if (no.hasAttribute('title')) no.removeAttribute('title');
      }
    };
    if (window.MutationObserver) new MutationObserver(S.sync).observe(n.oc, { childList: true, subtree: true });
    S.sync();
    requestAnimationFrame(function () { cv.el.classList.add('in'); });
    return S;
  }
  function rows() { return S.n.oc.querySelectorAll('.oc-row'); }
  function rel(e, ref) { var a = e.getBoundingClientRect(), b = ref.getBoundingClientRect(); return { x: (a.left - b.left) / s, y: (a.top - b.top) / s, w: a.width / s, h: a.height / s }; }
  function rowW(i) { var r = rel(rows()[i], S.cv.world); return { y: r.y + r.h / 2, h: r.h, x: r.x }; }
  function scanTo(i) {
    var r = rel(rows()[i], S.n.el); S.scan.style.top = r.y + 'px'; S.scan.style.opacity = 1;
  }
  function evShow(i, kind, head, text) {
    evHide();
    var r = rowW(i), e = el('div', 'vdev ' + kind); e.appendChild(el('b', null, head)); e.appendChild(document.createTextNode(' ' + text));
    e.style.left = (CARD.x + 420 + 16) + 'px'; e.style.top = r.y + 'px';
    S.cv.world.appendChild(e); S.ev = e;
  }
  function evHide() { if (S.ev && S.ev.parentNode) S.ev.parentNode.removeChild(S.ev); S.ev = null; }

  function fly(chip, x1, y1, x2, y2, ms, ok) {
    return new Promise(function (res) {
      var c = Math.max(50, Math.abs(x2 - x1) / 2), t0 = performance.now();
      (function f(now) {
        if (!ok()) { res(); return; }
        var t = Math.min(1, (now - t0) / ms), e = t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2, u = 1 - e;
        chip.style.left = (u * u * u * x1 + 3 * u * u * e * (x1 + c) + 3 * u * e * e * (x2 - c) + e * e * e * x2) + 'px';
        chip.style.top = (u * u * u * y1 + 3 * u * u * e * y1 + 3 * u * e * e * y2 + e * e * e * y2) + 'px';
        if (t < 1) requestAnimationFrame(f); else res();
      })(t0);
    });
  }

  function mkTicket(i, id, title) {
    var t = U.ticketCard({ id: id, title: title, state: 'r', meta: 'Filed by the review', x: TK[i].x, y: TK[i].y });
    t.el.classList.add('vdhide', 'vdshow'); S.cv.add(t, TK[i].x, TK[i].y); return t;
  }
  function mkQuestion(picked) {
    return U.question({
      kind: 'single', as: 'node', id: 'OF-40', title: 'Apple asks for an age rating. Which one?', suggestion: 'A', picks: picked ? ['A'] : [],
      choices: [{ key: 'A', label: '9+', detail: 'For ages 9 and up.', pros: ['No violence, no chat'] }, { key: 'B', label: '12+', detail: 'For ages 12 and up.' }]
    });
  }
  function ask(i) { return null; }

  // The finished still: the end of the verdict beat.
  function still() {
    build(); S.cv.el.classList.add('in');
    var n = S.n; S.words[0] = 'Passed'; n.setRunning(false); n.setLine(0, 'met'); n.setLine(1, ['r']); n.setLine(2, ['r']); n.setQuestionPill(1);
    var a = mkTicket(0, 'OF-41', 'Cut the trailer to 30 seconds'), b = mkTicket(1, 'OF-42', 'Fix the crash on older iPhones');
    a.el.classList.remove('vdhide'); b.el.classList.remove('vdhide');
    var r2 = rowW(1), r3 = rowW(2);
    S.cv.wire({ el: n.el, portY: r2.y - CARD.y }, a, {}); S.cv.wire({ el: n.el, portY: r3.y - CARD.y }, b, {});
    var q = mkQuestion(false); S.cv.add(q.el, QP.x, QP.y);
    var p = S.cv.svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
    p.setAttribute('class', 'askw'); p.setAttribute('d', U.curveD(CARD.x + 420, r2.y, QP.x, QP.y + 13));
    setTurn(1); setCap('Filed 2 itself. Asked you 1.', true);
  }

  var gen = 0, live = false;
  function sleep(ms, ok) { return new Promise(function (r) { setTimeout(r, ms); }).then(function () { return ok(); }); }

  async function run(ok) {
    while (ok()) {
      build(); setTurn(1); setCap('The turn ends. Now it checks every line.', true);
      var n = S.n, cv = S.cv, cx = CARD.x + 420;
      var Z = function (ms) { return sleep(ms, ok); };
      if (!await Z(800)) return;
      n.setLineTicket(0, 3, 'd');                                   // the last running ticket is done
      if (!await Z(1200)) return;
      n.setRunning(false); n.setBadge('review');                      // the badge, alone
      if (!await Z(1700)) return;
      // judge line 1: passed
      n.setReviewStep('Reading line 1'); scanTo(0);
      if (!await Z(850)) return;
      S.words[0] = 'Passed'; n.setLine(0, 'met'); evShow(0, 'met', 'Evidence.', '8 of 8 levels finished');
      if (!await Z(1800)) return;
      // line 2: not passed, and why
      evHide(); n.setReviewStep('Reading line 2'); scanTo(1);
      if (!await Z(850)) return;
      S.words[1] = 'Not passed'; S.sync(); evShow(1, 'gap', 'Why.', 'Apple sent the store page back: age rating missing');
      if (!await Z(1900)) return;
      // line 3: not passed, and why
      evHide(); n.setReviewStep('Reading line 3'); scanTo(2);
      if (!await Z(850)) return;
      S.words[2] = 'Not passed'; S.sync(); evShow(2, 'gap', 'Why.', 'Only 12 of 20 players finished: crash on older iPhones');
      if (!await Z(1900)) return;
      evHide(); S.scan.style.opacity = 0;
      n.setReviewStep('1 passed. 2 not passed.');
      setCap('One line passed. Two did not.');
      if (!await Z(1900)) return;                                     // the pause on the verdict
      n.setReviewStep('Filing what is missing');
      if (!await Z(900)) return;
      var items = [
        { text: 'Fix the crash on older iPhones', row: 2, slot: 1, id: 'OF-42', line: 2 },
        { text: 'Cut the trailer to 30 seconds', row: 1, slot: 0, id: 'OF-41', line: 1 },
        { text: 'Pick an age rating', row: 1, ask: true }
      ];
      var tix = {};
      for (var k = 0; k < items.length; k++) {
        var it = items[k], r = rowW(it.row), ch;
        scanTo(it.row);                                               // the source line lights
        if (!await Z(500)) return;
        var tk = null, w = null;
        if (!it.ask) { tk = mkTicket(it.slot, it.id, it.text); w = cv.wire({ el: n.el, portY: r.y - CARD.y }, tk, {}); w.draw(1100); }
        ch = el('div', 'vdchip' + (it.ask ? ' ask' : ''), it.text); cv.world.appendChild(ch);
        await fly(ch, cx + 6, r.y, it.ask ? QP.x : TK[it.slot].x, (it.ask ? QP.y : TK[it.slot].y) + 13, 1250, ok);
        if (!ok()) return;
        if (tk) { tk.el.classList.remove('vdhide'); n.setLine(it.line, ['r']); tix[it.id] = tk; }
        else {
          n.setQuestionPill(1);
          var q = mkQuestion(false); S.q = q; cv.add(q.el, QP.x, QP.y);
          var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('class', 'askw vdask'); p.style.opacity = 0;
          p.setAttribute('d', U.curveD(cx, r.y, QP.x, QP.y + 13)); cv.svg.appendChild(p); S.askw = p; requestAnimationFrame(function () { p.style.opacity = 1; });
        }
        ch.classList.add('gone');
        if (!await Z(700)) return;
      }
      S.scan.style.opacity = 0; n.setBadge(null);
      setCap('Filed 2 itself. Asked you 1.');
      if (!await Z(2200)) return;                                     // hold
      S.q.pick('9+');
      if (!await Z(1000)) return;
      S.q.pressSend();
      if (!await Z(500)) return;
      S.q.el.classList.add('vdleave'); S.askw.style.opacity = 0;
      if (!await Z(400)) return;
      S.q.el.parentNode && S.q.el.parentNode.removeChild(S.q.el); n.setQuestionPill(0);
      if (!await Z(600)) return;
      setTurn(2); setCap('Next turn. The new tickets finish.');
      if (!await Z(800)) return;
      tix['OF-41'].setState('d'); n.setLineTicket(1, 0, 'd');
      if (!await Z(500)) return;
      tix['OF-42'].setState('d'); n.setLineTicket(2, 0, 'd');
      if (!await Z(700)) return;
      n.setBadge('review'); n.setReviewStep('Checking the done-when lines');
      if (!await Z(900)) return;
      n.setReviewStep('Reading line 2'); scanTo(1);
      if (!await Z(550)) return;
      S.words[1] = 'Passed'; n.setLine(1, 'met'); evShow(1, 'met', 'Evidence.', 'Approved on the App Store');
      if (!await Z(900)) return;
      evHide(); n.setReviewStep('Reading line 3'); scanTo(2);
      if (!await Z(550)) return;
      S.words[2] = 'Passed'; n.setLine(2, 'met'); evShow(2, 'met', 'Evidence.', '20 of 20 players finished level one');
      if (!await Z(1100)) return;
      evHide(); S.scan.style.opacity = 0; n.setBadge(null);
      n.setReached('Reached just now'); n.setOpen(true);
      setCap('All three lines passed. Closed.');
      if (!await Z(3400)) return;
      cv.el.classList.remove('in');
      if (!await Z(600)) return;
    }
  }


  if (reduced) { still(); return; }
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) { live = true; var g = ++gen; run(function () { return live && g === gen; }); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(box);
})();
