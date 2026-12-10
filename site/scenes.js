// The scenes after the story. Each one shows its point instead of saying it, loops while on screen,
// and holds a finished still under reduced motion.
(() => {
  const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const NS = 'http://www.w3.org/2000/svg';
  const $ = (s, r = document) => r.querySelector(s);

  // Fade each block in once it scrolls into view.
  const blocks = document.querySelectorAll('.scene h2.big, .way, .harness, .lite');
  if (!reduced) {
    blocks.forEach((b) => b.classList.add('reveal'));
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('seen'); io.unobserve(e.target); } }), { threshold: 0.12 });
    blocks.forEach((b) => io.observe(b));
  }

  // Run a looping scene only while it is on screen; ok() turns false when it leaves.
  function onScreen(node, run, still) {
    if (reduced) { still?.(); return; }
    let gen = 0, live = false;
    new IntersectionObserver(([e]) => {
      if (e.isIntersecting && !live) { live = true; const g = ++gen; run(() => live && g === gen); }
      else if (!e.isIntersecting) live = false;
    }, { threshold: 0.3 }).observe(node);
  }
  const box = (n, root) => { const a = n.getBoundingClientRect(), b = root.getBoundingClientRect(); return { l: a.left - b.left, r: a.right - b.left, t: a.top - b.top, b: a.bottom - b.top, cx: (a.left + a.right) / 2 - b.left }; };
  const curve = (x1, y1, x2, y2) => `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`;

  // ---- 6. Your taste: written once, followed by every goal ----
  const way = $('.way');
  if (way) {
    const rules = [...way.querySelectorAll('.nrules li')];
    const G = [
      ['The Climb, on the App Store', ['Three looks drafted. You picked painted', '20 players tried it', 'Shipped on a Tuesday', 'Trailer done, then the store page']],
      ['The Climb, on Google Play', ['Three icon looks drafted. You picked one', '20 Android players tried it', 'Shipped on a Wednesday', 'Trailer reused, then the store page']],
      ['A second game', ['Three looks drafted. You picked pen', '20 people tried the demo', 'Shipped on a Monday', 'Trailer done, then the store page']],
    ];
    const wg = $('.wgoals', way);
    const items = G.map(([t, steps]) => { const d = el('div', 'wg'); d.append(el('h4', null, t)); const ul = el('ul'); d.append(ul); wg.append(d); return steps.map((s, i) => { const li = el('li'); const span = el('span'); span.append(el('b', null, `Rule ${i + 1}`), document.createTextNode(s)); li.append(el('i'), span); ul.append(li); return li; }); });
    onScreen(way, async (ok) => {
      while (ok()) {
        items.flat().forEach((li) => li.classList.remove('in')); rules.forEach((r) => r.classList.remove('on'));
        await wait(700);
        for (let r = 0; r < rules.length; r++) {
          if (!ok()) return;
          rules.forEach((x, j) => x.classList.toggle('on', j === r));
          for (const g of items) { await wait(330); g[r].classList.add('in'); }
          await wait(700);
        }
        rules.forEach((x) => x.classList.add('on'));
        await wait(3200);
      }
    }, () => { items.flat().forEach((li) => li.classList.add('in')); });
  }

  // ---- 7. Tools: a harness; each socket takes the tool you use ----
  const harness = $('.harness');
  if (harness) {
    const L = (n) => `url(assets/logos/${n}.svg)`;
    const S = [
      { label: 'Work tracker', a: -90, tools: [['Linear', 'linear']] },
      { label: 'Code', a: -30, tools: [['GitHub', 'github']] },
      { label: 'Coding agents', a: 30, multi: true, tools: [['Claude Code', 'claude'], ['Codex', 'openai'], ['Gemini CLI', 'googlegemini'], ['Any CLI', null]] },
      { label: 'Questions reach you in', a: 90, tools: [['Slack', 'slack'], ['Any webhook', null]] },
      { label: 'Accounts', a: 150, tools: [['Subscriptions', null], ['API keys', null]] },
      { label: 'Runs on', a: 210, tools: [['macOS', 'apple'], ['Linux', 'linux']] },
    ];
    const tool = ([name, logo], cls) => { const t = el('span', `tool${cls ? ' ' + cls : ''}`); if (logo) { const g = el('i', 'logo'); g.style.setProperty('--m', L(logo)); t.append(g); } t.append(document.createTextNode(name)); return t; };
    const socks = S.map((s) => {
      const d = el('div', 'sock'); d.append(el('span', 'slbl', s.label));
      const plug = el('div', `splug${s.multi ? ' multi' : ''}`);
      if (s.multi) s.tools.forEach((x) => plug.append(tool(x)));
      else plug.append(tool(s.tools[0]));
      d.append(plug);
      const link = el('i', 'slink');
      harness.append(link, d);
      return { ...s, d, plug, link, at: 0 };
    });
    const lay = () => {
      if (getComputedStyle($('.hring', harness)).display === 'none') return;
      const W = harness.clientWidth, H = harness.clientHeight, cx = W / 2, cy = H / 2;
      socks.forEach((s) => {
        const a = (s.a * Math.PI) / 180;
        const x = cx + Math.cos(a) * W * 0.38, y = cy + Math.sin(a) * H * 0.4;
        s.d.style.left = `${x}px`; s.d.style.top = `${y}px`;
        const r0 = 150, x0 = cx + Math.cos(a) * r0, y0 = cy + Math.sin(a) * r0;
        const len = Math.hypot(x - x0, y - y0) - 60;
        s.link.style.left = `${x0}px`; s.link.style.top = `${y0}px`; s.link.style.width = `${Math.max(0, len)}px`;
        s.link.style.transform = `rotate(${Math.atan2(y - y0, x - x0)}rad)`;
      });
    };
    lay(); addEventListener('resize', lay);
    onScreen(harness, async (ok) => {
      let k = 0;
      while (ok()) {
        // Swap one socket at a time: the old tool slides out, the next slides in.
        const s = socks[[3, 4, 5][k % 3]];
        socks.forEach((x) => x.link.classList.toggle('live', x === s));
        const cur = s.plug.querySelector('.tool');
        s.at = (s.at + 1) % s.tools.length;
        const nx = tool(s.tools[s.at], 'next');
        s.plug.append(nx);
        requestAnimationFrame(() => requestAnimationFrame(() => { cur.classList.add('out'); nx.classList.remove('next'); }));
        await wait(700); cur.remove();
        await wait(1100);
        k++;
      }
    });
  }

  // ---- 9. The end: one goal lights, then the wall fills ----
  const wall = $('.wall');
  if (wall) {
    const fin = wall.parentElement;
    const cols = Math.floor((fin.clientWidth - 6) / 28), rowsN = Math.floor((fin.clientHeight - 6) / 28);
    const n = Math.max(0, cols * rowsN);
    const cells = Array.from({ length: n }, () => { const c = el('i'); wall.append(c); return c; });
    const mid = Math.floor(rowsN / 2) * cols + Math.floor(cols / 2);
    const dist = cells.map((_, i) => Math.hypot((i % cols) - (mid % cols), Math.floor(i / cols) - Math.floor(mid / cols)));
    const order = cells.map((_, i) => i).sort((a, b) => dist[a] - dist[b] + (Math.random() - 0.5) * 3);
    if (reduced) { order.slice(0, Math.floor(n * 0.6)).forEach((i) => cells[i].classList.add('on')); cells[mid]?.classList.add('first'); }
    else onScreen(fin, async (ok) => {
      cells.forEach((c) => c.classList.remove('on', 'first'));
      await wait(500); cells[mid]?.classList.add('first');
      await wait(1100);
      const target = Math.floor(n * 0.62);
      for (let i = 1; i < target && ok(); i += 6) { for (let j = i; j < i + 6 && j < target; j++) cells[order[j]].classList.add('on'); await wait(16); }
    });
  }

  // ---- Links to the repository, taken from the Pages address, so no handle sits in the source ----
  if (location.hostname.endsWith('.github.io')) {
    const repo = `https://github.com/${location.hostname.split('.')[0]}/${location.pathname.split('/')[1]}`;
    for (const a of document.querySelectorAll('a[data-repo]')) a.href = a.dataset.repo ? `${repo}/${a.dataset.repo}` : repo;
  }

  // ---- Footer: the repository's numbers, when the deploy puts numbers.json beside the page ----
  const bar = $('.ff-bar');
  if (bar) {
    const NAMES = { 'clonometer.clones_7d': 'Clones this week', 'clonometer.clones_total': 'Clones so far', 'clonometer.unique_cloners': 'People who cloned it' };
    fetch('numbers.json', { cache: 'no-cache' })
      .then((r) => r.json())
      .then((file) => {
        for (const m of Object.values(file.metrics ?? {})) {
          const cell = el('div', 'm'); const label = el('span', 'l'); label.append(el('i'), String(NAMES[m.label] ?? m.label ?? ''));
          cell.append(label, el('b', null, String(m.display ?? ''))); bar.append(cell);
        }
        bar.hidden = bar.children.length === 0;
      }).catch(() => { bar.hidden = true; });
  }
})();
