(function () {
  'use strict';
  var U = window.AppUI, root = document.querySelector('.verdict');
  if (!U || !root) return;
  var reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  function el(t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; }
  var card = !!root.closest('.fcard');
  var T = function (a, b) { return card ? b : a; }, side = false;
  var W = card ? 640 : 1200, H = card ? 530 : 640, NW = card ? 600 : 420, TW = 270, CARD = card ? { x: 20, y: 18 } : { x: 40, y: 120 }, TK = [{ x: 520, y: 400 }, { x: 520, y: 510 }], QP = { x: 770, y: 56 }, NB = 0;
  function vpath(x, y1, y2, cls) {
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('fill', 'none'); if (cls) p.setAttribute('class', cls);
    var m = (y2 - y1) / 2; p.setAttribute('d', 'M' + x + ' ' + y1 + 'C' + x + ' ' + (y1 + m) + ' ' + x + ' ' + (y2 - m) + ' ' + x + ' ' + y2); S.cv.svg.appendChild(p); return p;
  }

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

  var ORIG = { title: 'The Climb is live on the App Store', lines: ['The game plays start to end', 'The store page is approved by Apple', 'Twenty players finished level one'], ev1: '8 of 8 levels finished', why2: 'Apple sent the store page back: age rating missing', why3: 'Only 12 of 20 players finished: crash on older iPhones', ev2: 'Approved on the App Store', ev3: '20 of 20 players finished level one', t2: 'Fix the crash on older iPhones', t1: 'Cut the trailer to 30 seconds', ask: 'Pick an age rating', qt: 'Apple asks for an age rating. Which one?', qa: ['9+', 'For ages 9 and up.', 'No violence, no chat'], qb: ['12+', 'For ages 12 and up.'], pk: '9+' };
  var STORIES = {
    game: { w: ['Build the eight levels', 'Playtest with 20 people'], title: 'The Climb is on the App Store', lines: ['Plays start to end', 'Apple approved the page', '20 players beat level one'], ev1: '8 of 8 levels finished', why2: 'Apple wants an age rating', why3: 'Crash on older iPhones: 12 of 20', ev2: 'Approved on the App Store', ev3: '20 of 20 beat level one', t2: 'Fix the older iPhone crash', t1: 'Cut trailer to 30 seconds', ask: 'Pick an age rating', qt: 'Apple asks for an age rating. Which one?', qa: ['9+', 'For ages 9 and up.', 'No violence, no chat'], qb: ['12+', 'For ages 12 and up.'], pk: '9+' },
    app: { w: ['Send the welcome email', 'Set up checkout'], title: 'Tally has 20 paying users', lines: ['Welcome email sent', 'Checkout approved', '20 freelancers paying'], ev1: 'Sent to 20 of 20 signups', why2: 'Refund policy page missing', why3: 'Only 6 freelancers paying', ev2: 'Provider approved checkout', ev3: '20 of 20 paying', t2: 'Resubmit to the provider', t1: 'Write the refund policy', ask: 'Pick a trial', qt: 'Free trial or a live demo?', qa: ['Live demo, no sign-up', 'Seen in ten seconds.', 'Fewer steps to try'], qb: ['14-day trial', 'Full access for two weeks.'], pk: 'Live demo, no sign-up' },
    growth: { w: ['Write the first emails', 'Book the calls'], title: 'Ten sales calls a month', lines: ['Emails sound like me', 'Emails reach the inbox', '10 calls booked'], ev1: '20 of 20 read as mine', why2: 'Emails landed in spam', why3: 'Only 2 calls booked', ev2: 'Inbox placement above 95%', ev3: '10 calls booked', t2: 'Warm the inbox a week', t1: 'Set up the sending domain', ask: 'Pick a discount rule', qt: 'A reply asks for a discount. Offer one?', qa: ['No, a smaller first project', 'Keeps your rate intact.', 'Still wins the work'], qb: ['10% off', 'Quick yes, lower rate.'], pk: 'No, a smaller first project' }
  };
  var ST = ORIG;
  function storyId() { var id = document.documentElement.dataset.story; return STORIES[id] ? id : 'game'; }
  function setTurn(n) { turnTxt.textContent = 'Turn ' + n; turnTxt.classList.remove('vdflip'); void turnTxt.offsetWidth; if (!reduced) turnTxt.classList.add('vdflip'); }
  var capT = 0;
  var beat = null;
  if (card) { var hd = root.closest('.fcard').querySelector('.fhead'); beat = hd.querySelector('.fbeat') || hd.appendChild(Object.assign(document.createElement('p'), { className: 'fbeat' })); }
  function bc(t) { if (card) setCap(t); }
  function setCap(t, now) {
    if (beat) { clearTimeout(capT); if (now || reduced) { beat.textContent = t; return; } beat.classList.add('swap'); capT = setTimeout(function () { beat.textContent = t; beat.classList.remove('swap'); }, 180); return; }
    clearTimeout(capT);
    if (now || reduced) { cap.textContent = t; cap.style.opacity = 1; return; }
    cap.style.opacity = 0; capT = setTimeout(function () { cap.textContent = t; cap.style.opacity = 1; }, 230);
  }

  function build() {
    if (card) { W = Math.max(480, root.clientWidth - 28); H = Math.max(380, root.clientHeight - 14); NW = 420; TW = 212; side = W >= 700; CARD = { x: Math.max(8, Math.round((W - (side ? 662 : 436)) / 2)), y: side ? Math.max(6, Math.round((H - 400) / 2)) : 8 }; sc.style.width = W + 'px'; sc.style.height = H + 'px'; fit(); }
    ST = card ? STORIES[storyId()] : ORIG;
    sc.textContent = '';
    var cv = U.canvas({ width: W, height: H }); cv.el.classList.add('vdcanvas'); sc.appendChild(cv.el);
    var n = U.outcomeNode({
      id: 'OF-40', title: ST.title, width: NW, stage: 'live', running: true, open: true,
      lines: [{ text: ST.lines[0], tickets: ['d', 'd', 'd', 'r'] }, { text: ST.lines[1] }, { text: ST.lines[2] }]
    });
    cv.add(n, CARD.x, CARD.y);
    if (card) { NB = CARD.y + (n.el.offsetHeight || 200); if (side) { TK = [{ x: CARD.x + NW + 30, y: CARD.y + 30 }, { x: CARD.x + NW + 30, y: CARD.y + 136 }]; QP = { x: CARD.x, y: NB + 62 }; } else { TK = [{ x: CARD.x, y: NB + 62 }, { x: CARD.x + 224, y: NB + 62 }]; QP = { x: Math.round((W - 440) / 2), y: NB + 62 + 84 }; } }
    var scan = el('div', 'vdscan'); n.el.appendChild(scan);
    S = { cv: cv, n: n, scan: scan, ev: null, extra: [], words: ['', '', ''], turn: [] };
    if (card && !side && ST.w) ST.w.forEach(function (t, i) { // the tickets this turn ran, at the foot of the card until the review files new ones
      var tk = U.ticketCard({ id: 'OF-3' + (8 + i), title: t, state: 'd', meta: 'Done this turn' }); cv.add(tk, TK[i].x, 0);
      var y = H - 8 - tk.el.offsetHeight; tk.el.style.top = y + 'px'; S.turn.push(tk.el, vpath(TK[i].x + 106, NB, y));
    });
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
    if (card) { e.style.left = CARD.x + 'px'; e.style.top = (NB + 8) + 'px'; e.style.width = NW + 'px'; e.style.boxSizing = 'border-box'; } else { e.style.left = (CARD.x + 420 + 16) + 'px'; e.style.top = r.y + 'px'; }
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
    var t = U.ticketCard({ id: id, title: title, state: 'r', meta: 'Filed by the review', x: TK[i].x, y: TK[i].y, width: undefined });
    t.el.classList.add('vdhide', 'vdshow'); S.cv.add(t, TK[i].x, TK[i].y); return t;
  }
  function mkQuestion(picked) {
    var qq = U.question({
      kind: 'single', as: 'node', id: 'OF-40', title: ST.qt, suggestion: 'A', picks: picked ? ['A'] : [],
      choices: [{ key: 'A', label: ST.qa[0], detail: ST.qa[1], pros: [ST.qa[2]] }, { key: 'B', label: ST.qb[0], detail: ST.qb[1] }]
    });
    return qq;
  }
  // Card mode: the question takes the foot of the card under the filed tickets; when it needs more room the camera pulls back.
  function placeQ(qel, wire) {
    if (!card || side) return;
    var h = qel.offsetHeight, top = TK[0].y + (S.tkH || 80) + 24, y = Math.max(top, H - 8 - h), k = Math.min(1, (H - 8) / (y + h));
    QP.y = y; qel.style.top = y + 'px'; if (wire) wire.setAttribute('d', 'M' + AXX() + ' ' + NB + 'L' + AXX() + ' ' + y);
    S.cv.setView({ x: Math.round(W / 2 * (1 - k)), y: 0, k: k }, 300);
  }
  function dropTurn(fade) { S.turn.forEach(function (e) { if (fade) { e.classList.add('vdleave'); e.style.opacity = 0; setTimeout(function () { e.remove(); }, 400); } else e.remove(); }); S.turn = []; }

  // The finished still: the end of the verdict beat.
  // The finished still: the end of the loop. Both filed tickets done, the question answered, every line passed, the outcome closed.
  function still() {
    build(); S.cv.el.classList.add('in'); dropTurn(false);
    var n = S.n; S.words = ['Passed', 'Passed', 'Passed']; n.setRunning(false); n.setLine(0, 'met'); n.setLine(1, 'met'); n.setLine(2, 'met');
    var a = mkTicket(0, 'OF-41', ST.t1), b = mkTicket(1, 'OF-42', ST.t2);
    a.el.classList.remove('vdhide'); b.el.classList.remove('vdhide'); a.setState('d'); b.setState('d');
    var r2 = rowW(1), r3 = rowW(2);
    if (card && !side) { vpath(TK[0].x + 106, NB, TK[0].y); vpath(TK[1].x + 106, NB, TK[1].y); } else { S.cv.wire({ el: n.el, portY: r2.y - CARD.y }, a, {}); S.cv.wire({ el: n.el, portY: r3.y - CARD.y }, b, {}); }
    var q = mkQuestion(false); S.cv.add(q.el, QP.x, QP.y); q.answer(ST.pk, { status: 'done' });
    var p = S.cv.svg.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
    p.setAttribute('class', 'askw'); p.setAttribute('d', card ? 'M' + AXX() + ' ' + NB + 'L' + AXX() + ' ' + QP.y : U.curveD(CARD.x + 420, r2.y, QP.x, QP.y + 13));
    S.tkH = a.el.offsetHeight; placeQ(q.el, p);
    n.setReached('Reached just now'); n.setOpen(true); S.sync();
    setTurn(2); setCap(CLOSED, true);
  }
  var CLOSED = 'All three lines passed. Closed.';

  function AXX() { return side ? CARD.x + 40 : CARD.x + 218; }
  var gen = 0, live = false;
  function sleep(ms, ok) { return new Promise(function (r) { setTimeout(r, ms); }).then(function () { return ok(); }); }

  async function run(ok) {
    while (ok()) {
      build(); setTurn(1); setCap('The turn ends. It checks every done-when line.', true);
      var n = S.n, cv = S.cv, cx = CARD.x + NW;
      var Z = function (ms) { return sleep(ms, ok); };
      if (!await Z(800)) return;
      n.setLineTicket(0, 3, 'd');                                   // the last running ticket is done
      if (!await Z(1200)) return;
      n.setRunning(false); n.setBadge('review');                      // the badge, alone
      if (!await Z(1700)) return;
      // judge line 1: passed
      n.setReviewStep('Reading line 1'); scanTo(0);
      if (!await Z(850)) return;
      S.words[0] = 'Passed'; n.setLine(0, 'met'); evShow(0, 'met', 'Evidence.', ST.ev1);
      if (!await Z(1800)) return;
      // line 2: not passed, and why
      evHide(); n.setReviewStep('Reading line 2'); scanTo(1); bc('Each line gets its evidence, or the reason it failed.');
      if (!await Z(850)) return;
      S.words[1] = 'Not passed'; S.sync(); evShow(1, 'gap', 'Why.', ST.why2);
      if (!await Z(1900)) return;
      // line 3: not passed, and why
      evHide(); n.setReviewStep('Reading line 3'); scanTo(2);
      if (!await Z(850)) return;
      S.words[2] = 'Not passed'; S.sync(); evShow(2, 'gap', 'Why.', ST.why3);
      if (!await Z(1900)) return;
      evHide(); S.scan.style.opacity = 0;
      n.setReviewStep('1 passed. 2 not passed.');
      setCap('One line passed. Two did not.');
      if (!await Z(3000)) return;                                     // the pause on the verdict
      n.setReviewStep('Filing what is missing'); bc('It files the missing work.'); dropTurn(true);
      if (!await Z(900)) return;
      var items = [
        { text: ST.t2, row: 2, slot: 1, id: 'OF-42', line: 2 },
        { text: ST.t1, row: 1, slot: 0, id: 'OF-41', line: 1 },
        { text: ST.ask, row: 1, ask: true }
      ];
      var tix = {};
      for (var k = 0; k < items.length; k++) {
        var it = items[k], r = rowW(it.row), ch;
        scanTo(it.row);                                               // the source line lights
        if (!await Z(500)) return;
        var tk = null, w = null;
        if (it.ask) {
          var q = mkQuestion(false); S.q = q; q.el.classList.add('vdhide', 'vdshow'); cv.add(q.el, QP.x, QP.y);
          var p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('class', 'askw vdask'); p.style.opacity = 0;
          p.setAttribute('d', card ? 'M' + AXX() + ' ' + NB + 'L' + AXX() + ' ' + QP.y : U.curveD(cx, r.y, QP.x, QP.y + 13)); cv.svg.appendChild(p); S.askw = p;
          S.tkH = tix['OF-41'] ? tix['OF-41'].el.offsetHeight : 80; placeQ(q.el, p);
        }
        if (!it.ask) { tk = mkTicket(it.slot, it.id, it.text); if (card && !side) { w = vpath(TK[it.slot].x + 106, NB, TK[it.slot].y); w.style.opacity = 0; w.style.transition = 'opacity .6s'; (function (q) { requestAnimationFrame(function () { q.style.opacity = 1; }); })(w); } else { w = cv.wire({ el: n.el, portY: r.y - CARD.y }, tk, {}); w.draw(1100); } }
        ch = el('div', 'vdchip' + (it.ask ? ' ask' : ''), it.text); cv.world.appendChild(ch);
        await fly(ch, cx + 6, r.y, it.ask ? QP.x : TK[it.slot].x, (it.ask ? QP.y : TK[it.slot].y) + 13, 1250, ok);
        if (!ok()) return;
        if (tk) { tk.el.classList.remove('vdhide'); n.setLine(it.line, ['r']); tix[it.id] = tk; }
        else { n.setQuestionPill(1); S.q.el.classList.remove('vdhide'); requestAnimationFrame(function () { S.askw.style.opacity = 1; }); }
        ch.classList.add('gone');
        if (!await Z(700)) return;
      }
      S.scan.style.opacity = 0; n.setBadge(null);
      setCap('Filed 2 itself. Asked you 1.');
      if (!await Z(2200)) return;                                     // hold
      S.q.pick(ST.pk);
      if (!await Z(1000)) return;
      S.q.pressSend();
      if (!await Z(500)) return;
      if (card && !side) { S.q.answer(ST.pk, { status: 'running' }); placeQ(S.q.el, S.askw); n.setQuestionPill(0); }
      else {
        S.q.el.classList.add('vdleave'); S.askw.style.opacity = 0;
        if (!await Z(400)) return;
        S.q.el.parentNode && S.q.el.parentNode.removeChild(S.q.el); n.setQuestionPill(0);
      }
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
      S.words[1] = 'Passed'; n.setLine(1, 'met'); evShow(1, 'met', 'Evidence.', ST.ev2);
      if (!await Z(900)) return;
      evHide(); n.setReviewStep('Reading line 3'); scanTo(2);
      if (!await Z(550)) return;
      S.words[2] = 'Passed'; n.setLine(2, 'met'); evShow(2, 'met', 'Evidence.', ST.ev3);
      if (!await Z(1100)) return;
      evHide(); S.scan.style.opacity = 0; n.setBadge(null);
      n.setReached('Reached just now'); n.setOpen(true);
      setCap(CLOSED);
      if (!await Z(3400)) return;
      cv.el.classList.remove('in');
      if (!await Z(600)) return;
    }
  }


  if (card) document.addEventListener('of:story', function () {
    if (reduced) { still(); return; }
    var g = ++gen, was = live;
    if (S && S.cv) S.cv.el.classList.remove('in');
    if (was) setTimeout(function () { if (g === gen && live) run(function () { return live && g === gen; }); }, 650);
  });
  if (reduced) { still(); return; }
  new IntersectionObserver(function (es) {
    var e = es[0];
    if (e.isIntersecting && !live) { live = true; var g = ++gen; run(function () { return live && g === gen; }); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(box);
})();
