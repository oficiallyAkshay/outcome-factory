// It asks when it needs you: one story, three times. Work runs, a question opens with options, a person answers, the work changes.
(() => {
  const root = document.querySelector('.asking');
  if (!root || !window.AppUI) return;
  const U = window.AppUI;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const base = new URL('../assets/', document.currentScript ? document.currentScript.src : location.href).href;
  const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  const stage = root.querySelector('.ak-stage'), fit = root.querySelector('.ak-fit');
  const cap = root.querySelector('.ak-cap'), tally = root.querySelector('.ak-tally');
  const card = !!root.closest('.fcard');
  const T = (a, b) => (card ? b : a);
  let side = false, gen = 0, live = false;
  let W = card ? 640 : 1100, H = card ? 530 : 440;
  let gx = 30, gy = 70, cv, node, askBox, cur, scale = 1, curTimer;

  const CYCLES0 = [
    { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-51', title: T('Should the game cost money up front, or be free with one purchase inside?', 'Free to download, or pay up front?'), suggestion: 'A',
        choices: [{ label: 'Free, pay once inside', pros: ['9 of 10 games like yours do this', 'More people try it'], cons: ['Needs a purchase screen'] }, { label: 'Pay up front', pros: ['Simplest'], cons: ['Fewer downloads'] }, { label: 'Free for now' }] },
      pick: 'A', cap: 'You picked. The plan grew a line.',
      apply() { const i = node.addLine(T('The one purchase works on every device', 'One purchase, every device'), 'none'); node.setLine(i, { text: T('The one purchase works on every device', 'One purchase, every device'), tickets: ['todo', 'todo', 'todo'] }); } },
    { label: 'Look and choose', line: 1, q: { kind: 'single', id: 'OF-52', title: 'Which look is your game?', choices: ['Pen sketch', 'Pixel', 'Painted'],
        files: [{ name: 'Pen sketch', image: true, href: base + 'sketch-s.jpg' }, { name: 'Pixel', image: true, href: base + 'pixel.png' }, { name: 'Painted', image: true, href: base + 'game-s.jpg' }] },
      pick: 'C', cap: 'You chose the look. Eight levels follow it.',
      apply() { node.setLine(1, { text: T('Every level is painted like the drawing', 'Levels are painted'), tickets: ['running', 'todo', 'todo', 'todo'] }); } },
    { label: 'Go on or stop', line: 2, q: { kind: 'cap', id: 'OF-53', title: T('Three tries at a smooth level 8 and it still stutters. Keep going?', 'Level 8 still stutters. Keep going?'), suggestion: 'Ship without level 8',
        choices: [{ label: 'Ship without level 8', detail: 'Seven levels pass every check' }, { label: 'Keep going', detail: 'Three more tries' }] },
      pick: 'Ship without level 8', cap: 'You called it. The work moved on.',
      apply() { node.setLine(2, { text: T('Seven levels run smoothly', 'Seven levels run smooth'), met: true, tickets: ['done', 'done', 'done'] }); chip(); } },
  ];
  let CYCLES = CYCLES0, chipTitle = 'Level 8: next update';
  const NODES = {
    game: { title: 'The Climb is on the App Store', lines: ['Plays on any iPhone', 'Levels match the sketch', 'Seven levels run smooth'], chip: 'Level 8: next update' },
    app: { title: 'Tally has 20 paying users', lines: ['Invoices match the sheet', 'Card payments work', '20 freelancers paying'], chip: 'Resubmit to the provider' },
    growth: { title: 'Ten sales calls a month', lines: ['200 companies that fit', 'Emails sound like me', '10 calls booked'], chip: 'Set up the sending domain' }
  };
  const storyId = () => (NODES[document.documentElement.dataset.story] ? document.documentElement.dataset.story : 'game');
  function cyclesFor(id) {
    if (id === 'game') return CYCLES0;
    const N = NODES[id].lines;
    const line3 = () => node.setLine(2, { text: N[2], met: true, tickets: ['done', 'done', 'done'] });
    if (id === 'app') return [
      { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-51', title: 'Free trial or a live demo?', suggestion: 'A',
          choices: [{ label: 'Live demo, no sign-up', pros: ['Seen in ten seconds'], cons: ['No saved work'] }, { label: '14-day trial', pros: ['Real data'], cons: ['Needs sign-up'] }] },
        pick: 'A', cap: 'You picked. The plan grew a line.', apply() { const t = 'Demo link on the home page'; const i = node.addLine(t, 'none'); node.setLine(i, { text: t, tickets: ['todo', 'todo', 'todo'] }); } },
      { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-52', title: 'Which price per month?', choices: ['$9', '$19', '$29'] },
        pick: 'A', cap: 'You chose the price. Checkout follows it.', apply() { node.setLine(1, { text: N[1], tickets: ['running', 'todo', 'todo', 'todo'] }); } },
      { label: 'Go on or stop', line: 2, q: { kind: 'cap', id: 'OF-53', title: 'The provider refused checkout twice. Keep going?', suggestion: 'Fix and resubmit',
          choices: [{ label: 'Fix and resubmit', detail: 'Add the refund page, retry' }, { label: 'Use another provider', detail: 'A week longer' }] },
        pick: 'Fix and resubmit', cap: 'You called it. The work moved on.', apply() { line3(); chip(); } }
    ];
    return [
      { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-51', title: 'A reply asks for a discount. Offer one?', suggestion: 'A',
          choices: [{ label: 'No, a smaller first project', pros: ['Keeps your rate'], cons: ['Smaller deal'] }, { label: '10% off', pros: ['Quick yes'] }, { label: 'Ask me each time' }] },
        pick: 'A', cap: 'You picked. The plan grew a line.', apply() { const t = 'Replies answered same day'; const i = node.addLine(t, 'none'); node.setLine(i, { text: t, tickets: ['todo', 'todo', 'todo'] }); } },
      { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-52', title: 'Which opening line?', choices: ['A question', 'A quick win', 'A short story'] },
        pick: 'A', cap: 'You chose the opener. Emails follow it.', apply() { node.setLine(1, { text: N[1], tickets: ['running', 'todo', 'todo', 'todo'] }); } },
      { label: 'Go on or stop', line: 2, q: { kind: 'cap', id: 'OF-53', title: 'Emails landed in spam twice. Keep going?', suggestion: 'Warm the inbox',
          choices: [{ label: 'Warm the inbox', detail: 'A week, then resend' }, { label: 'Switch sending tools', detail: 'Two days of setup' }] },
        pick: 'Warm the inbox', cap: 'You called it. The work moved on.', apply() { line3(); chip(); } }
    ];
  }

  function build() {
    if (card) { W = Math.max(480, root.clientWidth - 28); H = Math.max(380, root.clientHeight - 14); stage.style.width = W + 'px'; stage.style.height = H + 'px'; side = W >= 940; gx = Math.max(8, Math.round((W - (side ? 910 : 460)) / 2)) + (side ? 0 : 20); gy = side ? Math.max(8, Math.round((H - 330) / 2)) : 8; }
    stage.replaceChildren();
    cv = U.canvas({ width: W, height: H });
    stage.append(cv.el);
    const nd = card ? NODES[storyId()] : null;
    node = U.outcomeNode({ id: 'OF-50', title: nd ? nd.title : 'The Climb is live on the App Store', width: nd ? 420 : 420, running: true, open: true,
      lines: [{ text: nd ? nd.lines[0] : 'It plays on iPhones from 2019 on', met: true, tickets: ['done', 'done'] },
              { text: nd ? nd.lines[1] : 'Every level matches the drawing', tickets: ['running', 'todo', 'todo'] },
              { text: nd ? nd.lines[2] : 'Seven levels run smoothly', tickets: ['done', 'done', 'done', 'todo'] }] });
    cv.add(node, card ? (side ? gx : Math.round((W - 420) / 2)) : 30, card ? gy : 70);
    cur = el('div', 'ak-cur'); const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 20 24'); s.setAttribute('width', 20); s.setAttribute('height', 24);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', 'M2 1 L2 18 L6.5 14 L10 22 L13 20.5 L9.5 13 L16 13 Z'); p.setAttribute('fill', '#fff'); p.setAttribute('stroke', '#000'); p.setAttribute('stroke-width', '1.4'); p.setAttribute('stroke-linejoin', 'round'); s.append(p); cur.append(s);
    stage.append(cur); cur.style.opacity = 0;
    askBox = null; layout();
  }
  // Card mode: the question sits at the foot of the card, joined to the outcome by its wire; when it is taller than the room
  // between, the camera pulls back so all of it shows (never cut by the card).
  function slot(qel, wire) {
    const nb = gy + node.el.offsetHeight, h = qel.offsetHeight, y = Math.max(nb + 40, H - 8 - h), k = Math.min(1, (H - 8) / (y + h));
    qel.style.top = y + 'px'; wire.setAttribute('d', 'M' + W / 2 + ' ' + nb + 'L' + W / 2 + ' ' + y);
    cv.setView({ x: Math.round(W / 2 * (1 - k)), y: 0, k }, 300);
  }
  function vpath(x, y1, y2, cls) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('fill', 'none'); if (cls) p.setAttribute('class', cls);
    const m = (y2 - y1) / 2; p.setAttribute('d', 'M' + x + ' ' + y1 + 'C' + x + ' ' + (y1 + m) + ' ' + x + ' ' + (y2 - m) + ' ' + x + ' ' + y2); cv.svg.append(p); return p;
  }
  function chip() {
    const t = U.ticketCard({ id: 'OF-54', title: chipTitle, state: 'n', width: 212 });
    if (card && !side) {
      const y = gy + node.el.offsetHeight + 44; cv.add(t, Math.round(W / 2 - 106), y); t.el.classList.add('ak-chip');
      const pth = vpath(W / 2, gy + node.el.offsetHeight, y); pth.classList.add('ak-chip'); return;
    }
    const y = card ? gy + 26 : 96;
    cv.add(t, card ? gx + 450 : 540, y); cv.wire(node, t); t.el.classList.add('ak-chip');
  }
  function layout() {
    scale = Math.min(1, fit.clientWidth / W);
    stage.style.transform = 'scale(' + scale + ')';
    fit.style.height = Math.ceil(H * scale) + 'px';
  }
  let beat = null;
  if (card) { const hd = root.closest('.fcard').querySelector('.fhead'); beat = hd.querySelector('.fbeat') || hd.appendChild(Object.assign(document.createElement('p'), { className: 'fbeat' })); }
  function say(t) {
    if (beat) { beat.classList.add('swap'); setTimeout(() => { beat.textContent = t; beat.classList.remove('swap'); }, reduced ? 0 : 180); return; } cap.classList.remove('on'); setTimeout(() => { cap.textContent = t; cap.classList.add('on'); }, reduced ? 0 : 200); }
  function setTally(n, d) { tally.textContent = n + (n === 1 ? ' question' : ' questions') + ' for you · ' + d + ' decisions it made itself'; }
  function moveCur(target, ms) {
    const s = stage.getBoundingClientRect(), r = target.getBoundingClientRect();
    cur.style.transition = 'transform ' + ms + 'ms cubic-bezier(.4,.1,.2,1), opacity .3s';
    cur.style.transform = 'translate(' + ((r.left - s.left) / scale + Math.min(60, r.width * 0.4)) + 'px,' + ((r.top - s.top) / scale + r.height * 0.5) + 'px)';
  }
  async function tick(ms, ok) { const t0 = performance.now(); while (performance.now() - t0 < ms) { await new Promise((r) => setTimeout(r, 40)); if (!ok()) throw 0; } }
  function openQuestion(c, i) {
    node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'question');
    node.setQuestionPill(1);
    const q = U.question(Object.assign({ as: 'node' }, c.q));
    const nh = el('div', 'ak-nh'); nh.append(el('b', null, c.label)); q.el.insertBefore(nh, q.el.firstChild);
    if (card && !side) {
      if (askBox) askBox.close();
      cv.add(q.el, Math.round((W - 460) / 2), 0); const w = vpath(W / 2, 0, 0, 'askw'); node.el.classList.add('focus'); slot(q.el, w);
      askBox = { el: q.el, close() { if (q.el.parentNode) q.el.parentNode.removeChild(q.el); w.remove(); node.el.classList.remove('focus'); },
        answered(v) { q.answer(v, { status: 'running' }); node.el.classList.remove('focus'); slot(q.el, w); } };
      return q;
    }
    askBox = cv.askNode(node, q, { dx: card ? 30 : 70 });
    return q;
  }
  async function cycle(c, i, ok) {
    // a. work
    say(i ? [0, 14, 28][i] + ' calls made without you so far.' : 'The work runs without you.'); setTally(i, [0, 14, 28][i]);
    await tick(3000, ok);
    // b. it needs you: only this line waits, the rest runs on
    const q = openQuestion(c, i); say('Only this line waits. The rest runs on.'); setTally(i + 1, [0, 14, 28][i]);
    await tick(1500, ok);
    // c. you answer
    const opt = q.el.querySelector('.op[data-key="' + (c.pick === 'A' || c.pick === 'C' ? c.pick : 'A') + '"]') || q.el.querySelector('.op');
    cur.style.transition = 'none'; cur.style.transform = 'translate(' + (W - 330) + 'px,' + (H - 110) + 'px)'; cur.style.opacity = 1; void cur.offsetWidth;
    const target = c.pick === 'Ship without level 8' ? q.el.querySelector('.op') : opt;
    moveCur(target, 900); await tick(1000, ok);
    q.pick(c.pick); target.classList.add('ak-click'); await tick(550, ok);
    const send = q.el.querySelector('.qadd'); moveCur(send, 700); await tick(800, ok);
    q.pressSend(); send.classList.add('ak-click'); await tick(350, ok);
    // d. the work updates
    cur.style.opacity = 0; if (askBox.answered) askBox.answered(c.pick); else askBox.close(); node.setQuestionPill(0); cv.redraw();
    node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'running');
    node.setBadge('review', 'Updating the plan'); say(c.cap);
    await tick(1400, ok);
    node.setBadge(null);
    node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'running');
    c.apply(); setTally(i + 1, [14, 28, 41][i]);
    await tick(2000, ok);
  }
  async function loop(ok) {
    try {
      while (ok()) {
        if (card) { CYCLES = cyclesFor(storyId()); chipTitle = NODES[storyId()].chip; }
        build(); stage.classList.remove('out'); setTally(0, 0); cap.textContent = ''; cap.classList.remove('on');
        await tick(500, ok);
        for (let i = 0; i < CYCLES.length; i++) await cycle(CYCLES[i], i, ok);
        node.setLineTicket(2, 0, 'done'); say(FINAL); setTally(3, 41);
        await tick(3500, ok);
        stage.classList.add('out'); await tick(600, ok);
      }
    } catch (e) { /* left the screen */ }
  }
  // The final frame: all three questions answered, the plan changed by each, the last answer still shown.
  const FINAL = 'Three questions for you. 41 calls it made itself.';
  function still() {
    if (card) { CYCLES = cyclesFor(storyId()); chipTitle = NODES[storyId()].chip; }
    build(); layout();
    CYCLES.forEach((c, i) => {
      const q = openQuestion(c, i);
      if (askBox.answered) askBox.answered(c.pick); else { q.pick(c.pick); askBox.close(); }
      node.setQuestionPill(0); node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'running'); c.apply();
    });
    node.setLineTicket(2, 0, 'done'); cv.redraw();
    if (beat) beat.textContent = FINAL; else { cap.textContent = FINAL; cap.classList.add('on'); }
    setTally(3, 41);
  }

  addEventListener('resize', layout);
  if (card) document.addEventListener('of:story', () => {
    if (reduced) { still(); return; }
    const g = ++gen; stage.classList.add('out');
    if (live) setTimeout(() => { if (g === gen && live) loop(() => live && g === gen); }, 650);
  });
  if (reduced) { still(); return; }
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !live) { live = true; const g = ++gen; loop(() => live && g === gen); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
