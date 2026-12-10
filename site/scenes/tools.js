// "Bring your own tools": a static wall of logo tiles, grouped by role. Mounts into every .toolwall.
(function () {
  const base = new URL('../assets/logos/', document.currentScript ? document.currentScript.src : location.href).href;
  // Proof files: Linear adapters/tracker/linear.mjs; GitHub adapters/github.mjs; agents adapters/agent/presets.mjs and cli.mjs;
  // Slack and webhook adapters/chat.mjs; macOS and Linux README.md ("a Mac or a Linux machine").
  const G = [
    { h: 'Where your goals live', p: 'Reads each goal from your board and writes its progress back as comments.', t: [['Linear', 'linear']] },
    { h: 'Where your code lives', p: 'Opens a pull request for every piece of work and waits for your checks to pass.', t: [['GitHub', 'github']] },
    { h: 'Who does the building', p: 'Hands each task to the coding assistant you already pay for, and checks its work.', t: [['Claude Code', 'claude'], ['Codex', 'openai'], ['Gemini CLI', 'googlegemini'], ['Any CLI', null]] },
    { h: 'Where it reaches you', p: 'Asks you a question in chat only when it is stuck, and carries on once you answer.', t: [['Slack', 'slack'], ['Any webhook', null]] },
    { h: 'Where it runs', p: 'Runs on your own computer, with the logins you already have.', t: [['macOS', 'apple'], ['Linux', 'linux']] },
  ];
  const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt) e.textContent = txt; return e; };
  document.querySelectorAll('.toolwall').forEach((wall) => {
    if (wall.dataset.built) return; wall.dataset.built = '1';
    const tiles = [];
    G.forEach((g) => {
      const grp = mk('div', 'tw-group');
      const head = mk('div', 'tw-head'); head.append(mk('h3', '', g.h), mk('p', '', g.p));
      const row = mk('div', 'tw-tiles');
      g.t.forEach(([name, logo]) => {
        const t = mk('div', 'tw-tile'); tiles.push(t);
        let mark;
        if (logo) { mark = mk('i', 'tw-logo'); mark.style.setProperty('--m', `url("${base}${logo}.svg")`); mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', name); }
        else { mark = mk('i', 'tw-mono', name === 'Any CLI' ? '>_' : '</>'); mark.setAttribute('aria-hidden', 'true'); }
        t.append(mark, mk('span', 'tw-name', name)); row.append(t);
      });
      grp.append(head, row); wall.append(grp);
    });
    wall.append(mk('p', 'tw-line', 'It does not replace your tools. It runs them.'));
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !('IntersectionObserver' in window)) { wall.classList.add('in', 'still'); return; }
    wall.classList.add('armed');
    tiles.forEach((t, i) => t.style.setProperty('--d', `${i * 45}ms`));
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { wall.classList.add('in'); io.disconnect(); } }, { threshold: 0.12 });
    io.observe(wall);
  });
})();
