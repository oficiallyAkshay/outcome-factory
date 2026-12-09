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
    S = { cv: cv, n: n, scan: scan, ev: null, extra: [] };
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
    var n = S.n; n.setRunning(false); n.setLine(0, 'met'); n.setLine(1, ['r']); n.setLine(2, ['r']); n.setQuestionPill(1);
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
      build(); setTurn(1); setCap('The last ticket finishes. Time to check.', true);
      var n = S.n, cv = S.cv, rw, i;
      if (!await sleep(700, ok)) return;
      n.setLineTicket(0, 0, 'd');                                   // the last running ticket is done
      if (!await sleep(600, ok)) return;
      n.setRunning(false); n.setBadge('review');
      if (!await sleep(600, ok)) return;
      n.setReviewStep('Reading line 1'); scanTo(0);
      if (!await sleep(550, ok)) return;
      n.setLine(0, 'met'); evShow(0, 'met', 'Evidence.', '8 of 8 levels finished');
      if (!await sleep(700, ok)) return;
      n.setReviewStep('Reading line 2'); scanTo(1); evHide();
      if (!await sleep(500, ok)) return;
      evShow(1, 'gap', 'Gap.', 'No ticket works on this line yet.');
      if (!await sleep(650, ok)) return;
      n.setReviewStep('Reading line 3'); scanTo(2); evHide();
      if (!await sleep(500, ok)) return;
      evShow(2, 'gap', 'Gap.', 'No ticket works on this line yet.');
      if (!await sleep(650, ok)) return;
      evHide(); S.scan.style.opacity = 0;
      n.setReviewStep('3 things still missing');
      if (!await sleep(900, ok)) return;                              // the pause
      // the verdict: three items peel off the card
      setCap('Filed 2 itself. Asked you 1.');
      var r2 = rowW(1), r3 = rowW(2), cx = CARD.x + 420;
      var ta = mkTicket(0, 'OF-41', 'Cut the trailer to 30 seconds'), tb = mkTicket(1, 'OF-42', 'Fix the crash on older iPhones');
      var wa = cv.wire({ el: n.el, portY: r2.y - CARD.y }, ta, {}), wb = cv.wire({ el: n.el, portY: r3.y - CARD.y }, tb, {});
      wa.draw(850); wb.draw(850);
      var chips = [['Cut the trailer to 30 seconds', 0, r2.y, TK[0].x, TK[0].y + 13, ta, ''], ['Fix the crash on older iPhones', 1, r3.y, TK[1].x, TK[1].y + 13, tb, ''], ['Pick an age rating', 2, r2.y, QP.x, QP.y + 13, null, 'ask']];
      var flights = chips.map(function (c, k) {
        return sleep(k * 130, ok).then(function (go) {
          if (!go) return;
          var ch = el('div', 'vdchip ' + c[6], c[0]); cv.world.appendChild(ch);
          return fly(ch, CARD.x + 20, c[2], c[3], c[4], 900, ok).then(function () {
            if (!ok()) return;
            if (c[5]) { c[5].el.classList.remove('vdhide'); n.setLine(c[1] === 0 ? 1 : 2, ['r']); }
            else {
              n.setQuestionPill(1);
              var q = mkQuestion(false); S.q = q; cv.add(q.el, QP.x, QP.y);
              var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('class', 'askw vdask'); p.style.opacity = 0;
              p.setAttribute('d', U.curveD(cx, r2.y, QP.x, QP.y + 13)); cv.svg.appendChild(p); S.askw = p; requestAnimationFrame(function () { p.style.opacity = 1; });
            }
            ch.classList.add('gone');
          });
        });
      });
      await Promise.all(flights); if (!ok()) return;
      n.setBadge(null);
      if (!await sleep(2400, ok)) return;                             // hold: filed 2, asked 1
      S.q.pick('9+');
      if (!await sleep(900, ok)) return;
      S.q.pressSend();
      if (!await sleep(450, ok)) return;
      S.q.el.classList.add('vdleave'); S.askw.style.opacity = 0;
      if (!await sleep(350, ok)) return;
      S.q.el.parentNode && S.q.el.parentNode.removeChild(S.q.el); n.setQuestionPill(0);
      if (!await sleep(500, ok)) return;
      setTurn(2); setCap('Next turn. The new tickets finish.');
      if (!await sleep(700, ok)) return;
      ta.setState('d'); n.setLineTicket(1, 0, 'd');
      if (!await sleep(450, ok)) return;
      tb.setState('d'); n.setLineTicket(2, 0, 'd');
      if (!await sleep(600, ok)) return;
      n.setBadge('review'); n.setReviewStep('Reading line 2'); scanTo(1);
      if (!await sleep(450, ok)) return;
      n.setLine(1, 'met'); evShow(1, 'met', 'Evidence.', 'Approved on the App Store');
      if (!await sleep(650, ok)) return;
      n.setReviewStep('Reading line 3'); scanTo(2);
      if (!await sleep(450, ok)) return;
      n.setLine(2, 'met'); evShow(2, 'met', 'Evidence.', '20 of 20 players finished level one');
      if (!await sleep(750, ok)) return;
      evHide(); S.scan.style.opacity = 0; n.setBadge(null);
      n.setReached('Reached just now'); n.setOpen(true);
      setCap('All three lines met. Closed.');
      if (!await sleep(3400, ok)) return;
      cv.el.classList.remove('in');
      if (!await sleep(600, ok)) return;
    }
  }

  if (reduced) { still(); return; }
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) { live = true; var g = ++gen; run(function () { return live && g === gen; }); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(box);
})();
