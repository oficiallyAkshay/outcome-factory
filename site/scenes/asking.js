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
  const W = 1100, H = 440;
  let cv, node, askBox, cur, scale = 1, curTimer;

  const CYCLES = [
    { label: 'Pick one', line: 1, q: { kind: 'single', id: 'OF-51', title: 'Should the game cost money up front, or be free with one purchase inside?', suggestion: 'A',
        choices: [{ label: 'Free, pay once inside', pros: ['9 of 10 games like yours do this', 'More people try it'], cons: ['Needs a purchase screen'] }, { label: 'Pay up front', pros: ['Simplest'], cons: ['Fewer downloads'] }, { label: 'Free for now' }] },
      pick: 'A', cap: 'You picked. The plan grew a line.',
      apply() { const i = node.addLine('The one purchase works on every device', 'none'); node.setLine(i, { text: 'The one purchase works on every device', tickets: ['todo', 'todo', 'todo'] }); } },
    { label: 'Look and choose', line: 1, q: { kind: 'single', id: 'OF-52', title: 'Which look is your game?', choices: ['Pen sketch', 'Pixel', 'Painted'],
        files: [{ name: 'Pen sketch', image: true, href: base + 'sketch-s.jpg' }, { name: 'Pixel', image: true, href: base + 'pixel.png' }, { name: 'Painted', image: true, href: base + 'game-s.jpg' }] },
      pick: 'C', cap: 'You chose the look. Eight levels follow it.',
      apply() { node.setLine(1, { text: 'Every level is painted like the drawing', tickets: ['running', 'todo', 'todo', 'todo'] }); } },
    { label: 'Go on or stop', line: 2, q: { kind: 'cap', id: 'OF-53', title: 'Three tries at a smooth level 8 and it still stutters. Keep going?', suggestion: 'Ship without level 8',
        choices: [{ label: 'Ship without level 8', detail: 'Seven levels pass every check' }, { label: 'Keep going', detail: 'Three more tries' }] },
      pick: 'Ship without level 8', cap: 'You called it. The work moved on.',
      apply() { node.setLine(2, { text: 'Seven levels run smoothly', met: true, tickets: ['done', 'done', 'done'] }); chip(); } },
  ];

  function build() {
    stage.replaceChildren();
    cv = U.canvas({ width: W, height: H });
    stage.append(cv.el);
    node = U.outcomeNode({ id: 'OF-50', title: 'The Climb is live on the App Store', width: 420, running: true, open: true,
      lines: [{ text: 'It plays on iPhones from 2019 on', met: true, tickets: ['done', 'done'] },
              { text: 'Every level matches the drawing', tickets: ['running', 'todo', 'todo'] },
              { text: 'Seven levels run smoothly', tickets: ['done', 'done', 'done', 'todo'] }] });
    cv.add(node, 30, 70);
    cur = el('div', 'ak-cur'); const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 20 24'); s.setAttribute('width', 20); s.setAttribute('height', 24);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', 'M2 1 L2 18 L6.5 14 L10 22 L13 20.5 L9.5 13 L16 13 Z'); p.setAttribute('fill', '#fff'); p.setAttribute('stroke', '#000'); p.setAttribute('stroke-width', '1.4'); p.setAttribute('stroke-linejoin', 'round'); s.append(p); cur.append(s);
    stage.append(cur); cur.style.opacity = 0;
    askBox = null; layout();
  }
  function chip() {
    const t = U.ticketCard({ id: 'OF-54', title: 'Level 8: next update', state: 'n', width: 212 });
    const y = 96;
    cv.add(t, 540, y); cv.wire(node, t); t.el.classList.add('ak-chip');
  }
  function layout() {
    scale = Math.min(1, fit.clientWidth / W);
    stage.style.transform = 'scale(' + scale + ')';
    fit.style.height = Math.ceil(H * scale) + 'px';
  }
  function say(t) { cap.classList.remove('on'); setTimeout(() => { cap.textContent = t; cap.classList.add('on'); }, reduced ? 0 : 200); }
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
    askBox = cv.askNode(node, q, { dx: 70 });
    return q;
  }
  async function cycle(c, i, ok) {
    // a. work
    say('Work is running.'); setTally(i, [0, 14, 28][i]);
    await tick(1500, ok);
    // b. it needs you
    const q = openQuestion(c, i); say('Something needs you.'); setTally(i + 1, [0, 14, 28][i]);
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
    cur.style.opacity = 0; askBox.close(); node.setQuestionPill(0); cv.redraw();
    node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'running');
    node.setBadge('review', 'Updating the plan'); say('Updating the plan.');
    await tick(1400, ok);
    node.setBadge(null);
    node.setLineTicket(c.line, c.line === 2 ? 3 : 0, 'running');
    c.apply(); say(c.cap); setTally(i + 1, [14, 28, 41][i]);
    await tick(2000, ok);
  }
  async function loop(ok) {
    try {
      while (ok()) {
        build(); stage.classList.remove('out'); setTally(0, 0); cap.textContent = ''; cap.classList.remove('on');
        await tick(500, ok);
        for (let i = 0; i < CYCLES.length; i++) await cycle(CYCLES[i], i, ok);
        node.setLineTicket(2, 0, 'done'); say('It works. It asks when it needs you. Then it carries on.'); setTally(3, 41);
        await tick(3500, ok);
        stage.classList.add('out'); await tick(600, ok);
      }
    } catch (e) { /* left the screen */ }
  }
  function still() {
    build(); layout(); openQuestion(CYCLES[0], 0); cap.textContent = 'Something needs you.'; cap.classList.add('on'); setTally(1, 0);
  }
  addEventListener('resize', layout);
  if (reduced) { still(); return; }
  let gen = 0, live = false;
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !live) { live = true; const g = ++gen; loop(() => live && g === gen); }
    else if (!e.isIntersecting) live = false;
  }, { threshold: 0.3 }).observe(root);
})();
