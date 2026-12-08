// The scenes after the story. Each one shows its point instead of saying it, loops while on screen,
// and holds a finished still under reduced motion.
(() => {
  const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const NS = 'http://www.w3.org/2000/svg';
  const $ = (s, r = document) => r.querySelector(s);

  // Fade each block in once it scrolls into view.
  const blocks = document.querySelectorAll('.scene h2.big, .burst, .queue, .trace, .days, .decide, .way, .harness, .size');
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

  // ---- 1. Imagine it: a sentence bursts into what done means, then every line is met ----
  const GOALS = [
    ['Every customer hears back within the hour, day or night.', ['Help center rewritten from every past reply', 'Replies drafted in your voice', 'Hard cases routed to you, with a summary', '!Refunds: your rule, asked once']],
    ['Our app works fully offline.', ['Every screen reads from a local store', 'Changes sync when the network returns', 'Every flow tested with the network off', '!Conflicts: settled by your rule']],
    ['A new user reaches their first win in five minutes.', ['Sign-up cut from six screens to two', 'A sample project waits on first open', 'Each drop-off step measured', '!Welcome flow: your pick of two']],
    ['The Android app matches the iPhone app, screen for screen.', ['Every iPhone screen listed', 'Each screen built and compared', 'Gaps found and closed', '!Store listing: ready for your yes']],
  ];
  const burst = $('.burst');
  if (burst) {
    const goal = $('.bgoal', burst), cards = $('.bcards', burst), svg = $('.bwires', burst);
    let k = 0;
    const build = (g, done) => {
      cards.replaceChildren(); svg.replaceChildren();
      return g[1].map((t) => {
        const you = t[0] === '!';
        const c = el('div', `bcard${you ? ' you' : ''}${done ? ' in ok' : ''}`);
        c.append(el('small', null, you ? 'You decide' : 'Done when'), document.createTextNode(you ? t.slice(1) : t), el('i'));
        cards.append(c);
        return c;
      });
    };
    const wire = (c) => {
      const a = box(goal, burst), b = box(c, burst);
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', curve(a.cx, a.b + 4, b.cx, b.t));
      svg.append(p);
      return p;
    };
    onScreen(burst, async (ok) => {
      while (ok()) {
        const g = GOALS[k];
        burst.classList.remove('met');
        const cs = build(g, false);
        goal.textContent = '';
        for (let i = 1; i <= g[0].length && ok(); i++) { goal.textContent = g[0].slice(0, i); await wait(26); }
        await wait(500);
        const ws = [];
        for (const c of cs) { if (!ok()) return; const w = wire(c); ws.push(w); requestAnimationFrame(() => w.classList.add('in')); c.classList.add('in'); await wait(240); }
        await wait(700);
        for (let i = 0; i < cs.length; i++) { if (!ok()) return; cs[i].classList.add('ok', 'pop'); ws[i].classList.add('ok'); await wait(650); }
        burst.classList.add('met');
        await wait(2600);
        k = (k + 1) % GOALS.length;
      }
    }, () => { goal.textContent = GOALS[0][0]; build(GOALS[0], true); burst.classList.add('met'); });
  }

  // ---- 2. Your order holds: the picker reads down your list ----
  const queue = $('.queue');
  if (queue) {
    const list = $('.qlist', queue), scan = $('.qscan', queue), slots = [...queue.querySelectorAll('.qslot')], why = $('.qwhy', queue);
    const Q = ['Launch the new pricing page', 'Every customer hears back within the hour', 'Our app works fully offline', 'Move billing to the new provider', 'The docs answer last year\'s questions'];
    const rows = Q.map((t, i) => { const li = el('li'); const s = el('span', 'qs'); li.append(el('span', 'qn', String(i + 1)), el('span', null, t), s); list.append(li); li.style.top = `${i * 76}px`; return { li, s }; });
    const look = (i) => { rows.forEach((r, j) => r.li.classList.toggle('look', j === i)); scan.style.top = `${i * 76 + 32}px`; };
    const fill = (n, label, text) => { const s = slots[n]; s.replaceChildren(); if (!text) { s.className = 'qslot'; return; } s.className = 'qslot full'; const d = el('div'); d.append(el('small', null, label), document.createTextNode(text)); s.append(d); };
    const reset = () => { rows.forEach((r) => { r.li.className = ''; r.s.textContent = ''; }); fill(0); fill(1); why.textContent = ''; };
    onScreen(queue, async (ok) => {
      while (ok()) {
        reset(); await wait(900);
        const step = async (fn, ms) => { if (!ok()) throw 0; fn(); await wait(ms); };
        try {
          await step(() => look(0), 900);
          await step(() => { rows[0].li.classList.add('blocked'); rows[0].s.textContent = 'Needs goal 4 first'; why.textContent = 'Goal 1 needs goal 4. So goal 4 goes now, in goal 1\'s place.'; }, 1600);
          await step(() => { rows[3].li.classList.add('need'); rows[3].s.textContent = 'Needed by goal 1'; }, 900);
          await step(() => { fill(0, 'For goal 1', Q[3]); rows[3].li.classList.add('gone'); }, 1300);
          await step(() => look(1), 800);
          await step(() => { rows[1].s.textContent = 'Ready'; fill(1, 'Ready', Q[1]); rows[1].li.classList.add('gone'); why.textContent = 'Next in your order, and ready.'; }, 1600);
          await step(() => look(2), 800);
          await step(() => { rows[2].li.classList.add('ask'); rows[2].s.textContent = 'Waits on your answer'; why.textContent = 'Goal 3 waits for you. It keeps its place, and nothing skips your order to fill it.'; }, 2400);
          await step(() => { fill(0); rows[0].li.classList.remove('blocked'); rows[0].s.textContent = 'Ready now'; look(0); why.textContent = 'Goal 4 is done. Goal 1 is ready, and still first.'; }, 1200);
          await step(() => { fill(0, 'Ready', Q[0]); rows[0].li.classList.add('gone'); }, 3000);
        } catch { return; }
      }
    }, () => { rows[0].li.classList.add('blocked'); rows[0].s.textContent = 'Needs goal 4 first'; rows[2].li.classList.add('ask'); rows[2].s.textContent = 'Waits on your answer'; fill(0, 'For goal 1', Q[3]); fill(1, 'Ready', Q[1]); });
  }

  // ---- 3. AI that answers to you: every piece of work traces up to a line you wrote ----
  const trace = $('.trace');
  if (trace) {
    const svg = $('.twires', trace), tg = $('.tgoal', trace), tl = $('.tlines', trace), tw = $('.twork', trace);
    const T = [
      ['The game plays start to end', [['Build eight levels', '8 levels in the build'], ['Playtest, 200 runs', '200 runs logged'], ['Fix every crash', '0 crashes left']]],
      ['The store page is ready', [['Icon', 'Icon you approved'], ['Screenshots', '6 screenshots'], ['Trailer', 'Trailer cut']]],
      ['Apple approves it', [['Sign the build', 'Signed build'], ['Privacy forms', 'Forms filed'], ['Age rating', 'Rated 9+, your call']]],
    ];
    const lines = T.map(([t]) => { const d = el('div', 'tline'); d.append(el('small', null, 'Done when'), document.createTextNode(t)); tl.append(d); return d; });
    const work = T.flatMap(([, ws], li) => ws.map(([t, proof]) => { const d = el('div', 'tw'); d.append(document.createTextNode(t), el('b', null, proof)); d.dataset.line = li; tw.append(d); return d; }));
    let up = [], top = [];
    const draw = () => {
      if (getComputedStyle(svg).display === 'none') return;
      svg.replaceChildren();
      const g = box(tg, trace);
      top = lines.map((l) => { const b = box(l, trace); const p = document.createElementNS(NS, 'path'); p.setAttribute('d', curve(b.cx, b.t, g.cx, g.b)); svg.append(p); return p; });
      up = work.map((w) => { const a = box(w, trace), b = box(lines[w.dataset.line], trace); const p = document.createElementNS(NS, 'path'); p.setAttribute('d', curve(a.cx, a.t, b.cx, b.b)); svg.append(p); return p; });
    };
    const pulse = async (path) => {
      if (!path || !path.getTotalLength) return;
      const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', 4); svg.append(c);
      const L = path.getTotalLength();
      for (let i = 0; i <= 20; i++) { const pt = path.getPointAtLength(L - (L * i) / 20); c.setAttribute('cx', pt.x); c.setAttribute('cy', pt.y); await wait(22); }
      c.remove();
    };
    draw(); addEventListener('resize', draw);
    const reset = () => { work.forEach((w) => (w.className = 'tw')); lines.forEach((l) => (l.className = 'tline')); tg.classList.remove('lit'); [...up, ...top].forEach((p) => p.classList.remove('lit')); };
    onScreen(trace, async (ok) => {
      while (ok()) {
        reset(); draw(); await wait(800);
        const order = [0, 3, 6, 1, 4, 7, 2, 5, 8];
        for (const i of order) {
          if (!ok()) return;
          work[i].classList.add('run'); await wait(550);
          work[i].classList.replace('run', 'ok'); up[i]?.classList.add('lit'); pulse(up[i]); await wait(420);
          const li = +work[i].dataset.line;
          if (work.filter((w) => +w.dataset.line === li).every((w) => w.classList.contains('ok'))) { lines[li].classList.add('ok'); top[li]?.classList.add('lit'); pulse(top[li]); await wait(500); }
        }
        tg.classList.add('lit');
        await wait(3000);
      }
    }, () => { work.forEach((w) => w.classList.add('ok')); lines.forEach((l) => l.classList.add('ok')); tg.classList.add('lit'); });
  }

  // ---- 4. It picks up where it stopped: a nine-day run, four stops, nothing run twice ----
  const days = $('.days');
  if (days) {
    const track = $('.dtrack', days), cOnce = $('.cOnce', days), cStops = $('.cStops', days), cTwice = $('.cTwice', days);
    const N = 24;
    const STOPS = { 5: ['💤', 'Laptop slept'], 11: ['💥', 'Run crashed'], 16: ['🪫', 'Account ran out'], 20: ['🔄', 'Machine restarted'] };
    const cells = Array.from({ length: N }, (_, i) => { const c = el('div', 'dstep'); if (i % 3 === 0) c.append(el('span', 'dday', `Day ${1 + Math.floor(i / 3)}`)); track.append(c); return c; });
    const reset = () => { cells.forEach((c) => { c.classList.remove('ok', 'cur', 'cut'); c.querySelector('.dstop')?.remove(); }); cOnce.textContent = '0'; cStops.textContent = '0'; cTwice.textContent = '0'; };
    onScreen(days, async (ok) => {
      while (ok()) {
        reset(); await wait(700);
        let done = 0, stops = 0;
        for (let i = 0; i < N; i++) {
          if (!ok()) return;
          cells[i].classList.add('cur'); await wait(420);
          if (STOPS[i]) {
            const [e, t] = STOPS[i];
            cells[i].classList.add('cut');
            const lab = el('span', 'dstop'); lab.append(el('em', null, e), document.createTextNode(t)); cells[i].append(lab);
            cStops.textContent = String(++stops);
            await wait(1500); if (!ok()) return;
            lab.className = 'dstop fixed'; lab.lastChild.textContent = 'Picked up here';
            cells[i].classList.remove('cut'); await wait(900);
          }
          cells[i].classList.replace('cur', 'ok');
          cOnce.textContent = String(++done);
          if (STOPS[i]) setTimeout(() => cells[i].querySelector('.dstop')?.remove(), 1600);
        }
        await wait(3200);
      }
    }, () => { cells.forEach((c) => c.classList.add('ok')); cOnce.textContent = String(N); cStops.textContent = '4'; });
  }

  // ---- 5. It asks. You decide. Options, an outcome to serve, and the rest keeps moving ----
  const decide = $('.decide');
  if (decide) {
    const q = $('.dcq', decide), opts = $('.dcopts', decide), after = $('.dcafter', decide), round = $('.dcround', decide);
    const forB = $('.dcfor b', decide);
    const br = [...decide.querySelectorAll('.dbranch')];
    const names = ['Store page', 'Playtest', 'Level art'];
    br.forEach((b, i) => { b.querySelector('b').textContent = names[i]; });
    const setB = (i, pct, text, waiting) => { const b = br[i]; b.querySelector('s').style.width = `${pct}%`; b.querySelector('span').textContent = text; b.classList.toggle('wait', !!waiting); };
    const img = (src, alt) => { const m = el('img'); m.src = src; m.alt = alt; m.loading = 'lazy'; return m; };
    const opt = (pic, title, sub, rec) => { const o = el('div', 'dopt'); o.append(pic); const p = el('p', null, title); p.append(el('small', null, sub)); o.append(p); if (rec) o.append(el('span', 'rec', 'Recommended')); return o; };
    const round1 = () => [
      opt(img('assets/sketch-s.jpg', 'Pen sketch look'), 'Pen, like your page', 'Closest to the notebook'),
      opt(img('assets/pixel.png', 'Pixel look'), 'Pixel', 'Fastest to build'),
      opt(img('assets/game-s.jpg', 'Painted look'), 'Painted', 'Best for the store page', true),
    ];
    const round2 = () => {
      const ba = el('div', 'ba'); ba.append(img('assets/sketch-s.jpg', 'Before: your page'), img('assets/game-s.jpg', 'After: the level'));
      const o1 = opt(ba, 'Ship this level', 'Before: your page. After: the level', true); o1.style.gridColumn = 'span 2';
      return [o1, opt(img('assets/game-s.jpg', 'The level'), 'Another pass', 'Tell it what to change')];
    };
    onScreen(decide, async (ok) => {
      while (ok()) {
        try {
          const step = async (fn, ms) => { if (!ok()) throw 0; fn(); await wait(ms); };
          await step(() => { forB.textContent = 'The game from your page plays start to end'; round.textContent = 'Round 1'; q.textContent = 'Which look should the levels use?'; opts.className = 'dcopts'; opts.replaceChildren(); after.textContent = ''; setB(0, 20, 'Working', false); setB(1, 30, 'Working', false); setB(2, 10, 'Waits for your pick', true); }, 500);
          for (const o of round1()) await step(() => opts.append(o), 250);
          for (let t = 0; t < 3; t++) await step(() => { setB(0, 30 + t * 12, 'Still working', false); setB(1, 40 + t * 12, 'Still working', false); }, 900);
          await step(() => { opts.children[2].classList.add('pick'); opts.classList.add('chosen'); after.textContent = 'You picked painted, two days later. Level art picks up where it stopped.'; setB(2, 30, 'Working again', false); }, 2400);
          await step(() => { round.textContent = 'Round 2'; q.textContent = 'Level 1 is built. Here it is, before and after.'; opts.className = 'dcopts'; opts.replaceChildren(...round2()); after.textContent = ''; setB(2, 70, 'Waits for your yes', true); setB(0, 80, 'Still working', false); setB(1, 85, 'Still working', false); }, 3000);
          await step(() => { opts.children[0].classList.add('pick'); opts.classList.add('chosen'); after.textContent = 'Shipped to the build. Seven levels to go, the same way.'; setB(2, 100, 'Met', false); setB(0, 100, 'Met', false); setB(1, 100, 'Met', false); }, 3400);
        } catch { return; }
      }
    }, () => { q.textContent = 'Which look should the levels use?'; opts.replaceChildren(...round1()); opts.children[2].classList.add('pick'); opts.classList.add('chosen'); setB(0, 60, 'Working', false); setB(1, 70, 'Working', false); setB(2, 30, 'Working again', false); });
  }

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

  // ---- 8. Small enough to read: every file, sized by its lines ----
  const size = $('.size');
  if (size) {
    fetch('facts.json').then((r) => r.json()).then((f) => {
      const tree = $('.tree', size), num = $('.sLines', size);
      { const fs = $('.sFiles', size); fs.textContent = `in ${f.files} files · ${f.dependencies} dependencies · `; fs.append(el('span', 'sDate', `counted ${f.date}`)); }
      const tiles = f.rows.map((r) => {
        const d = el('div', `tf ${r.file.split('/')[0]}`);
        d.style.flex = `${r.lines} 1 ${Math.max(46, r.lines * 0.9)}px`;
        d.title = `${r.file}: ${r.lines} lines`;
        d.append(el('b', null, r.file.split('/').pop().replace('.mjs', '')), el('span', null, String(r.lines)));
        tree.append(d); return d;
      });
      const fmt = (v) => Math.round(v).toLocaleString('en-US');
      const show = () => { num.textContent = fmt(f.lines); tiles.forEach((t) => t.classList.add('in')); };
      if (reduced) return show();
      let done = false;
      new IntersectionObserver(([e]) => {
        if (!e.isIntersecting || done) return;
        done = true;
        const t0 = performance.now();
        const tick = (t) => {
          const p = Math.min(1, (t - t0) / 1600);
          num.textContent = fmt(f.lines * (1 - Math.pow(1 - p, 3)));
          tiles.forEach((x, i) => { if (i / tiles.length <= p) x.classList.add('in'); });
          if (p < 1) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, { threshold: 0.4 }).observe(size);
    }).catch(() => { size.hidden = true; });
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
  if (bar && location.protocol === 'https:') {
    fetch('numbers.json', { cache: 'no-cache' })
      .then((r) => r.json())
      .then((file) => {
        for (const m of Object.values(file.metrics ?? {})) {
          const cell = el('div', 'm'); const label = el('span', 'l'); label.append(el('i'), String(m.label ?? ''));
          cell.append(label, el('b', null, String(m.display ?? ''))); bar.append(cell);
        }
        bar.hidden = bar.children.length === 0;
      }).catch(() => { bar.hidden = true; });
  }
})();
