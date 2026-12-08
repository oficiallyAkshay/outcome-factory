// One goal, told by scrolling.
// The section is tall; its stage sticks while you scroll. Scroll position becomes progress (0..1),
// and progress becomes a point in a list of events, replayed from the start each frame.
// The story: you write one goal. It plans the work as a dependency graph: small pieces, grouped into stages,
// each stage with what "done" means. Pieces run as soon as what they depend on is done, several at once.
// When only you can decide, everything stops and it asks you: that is its own moment. Midway you add more work;
// it finds the right place in the graph. The last stage has no end of its own: it keeps going until a number is reached.
(function () {
  const GOAL = 'Build the game I sketched at fourteen. Get it on the App Store, and keep going until 100 people play it.';
  // The opening: the goal is typed into a large box, Start is pressed, then the app rises into view.
  const TYPED = 0.045, HL = [0.048, 0.052, 0.056], PRESS = 0.061, TYPE_END = 0.076;
  // The goal in parts; the key phrases light up one by one as it reads them.
  const PARTS = [['Build the game I sketched', 1], [' at fourteen. Get it on the '], ['App Store', 2], [', and keep going until '], ['100 people play it', 3], ['.']];
  function goalSpans(box) {
    return PARTS.map(([t, k]) => { const s = el('span', k ? `hl k${k}` : null); box.append(s); return [s, t, k]; });
  }

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const clamp = (x) => Math.max(0, Math.min(1, x));
  function pic(cls, img, cx, cy, z, r) {
    const n = el('div', `pic ${cls}`);
    const W = z, H = z * (2 / 3);
    n.style.backgroundImage = `url(assets/${img})`;
    n.style.backgroundSize = `${z * 100}% auto`;
    const px = W > 1 ? (cx * W - 0.5) / (W - 1) : 0.5;
    const py = H > r ? (cy * H - r / 2) / (H - r) : 0.5;
    n.style.backgroundPosition = `${clamp(px) * 100}% ${clamp(py) * 100}%`;
    return n;
  }
  const G = 'game-s.jpg', S = 'sketch-s.jpg';

  // Stages: one node each. checks: the lines of "done when", each met when its piece is done.
  // sk: shown as shape only, so the story nodes stand out. x, y: where the node sits, in percent.
  const STAGES = {
    style: { n: '01', name: 'Art style', x: 10, y: 50, checks: [['Three looks drafted', 'y_draft'], ['You pick one', 'y_pick'], ['Every drawing redone in it', 'y_all']] },
    build: { n: '02', name: 'Build the game', sk: true, x: 30, y: 27 },
    playtest: { n: '03', name: 'Playtest', x: 51, y: 27, checks: [['200 test runs played', 't_run'], ['No level stops most testers', 't_hard'], ['Every level retested', 't_retest']] },
    store: { n: '04', name: 'Store page', sk: true, x: 30, y: 76 },
    ship: { n: '05', name: 'App Store', x: 71.5, y: 27, checks: [['Signed build uploaded', 'h_sign'], ['Privacy and age forms filed', 'h_forms'], ['Apple approves it', 'h_review'], ['Live on the App Store', 'h_live']] },
    android: { n: '+', name: 'Google Play', added: true, x: 71.5, y: 76, checks: [['Controls work on touch', 'd_port'], ['Tested on 6 phones', 'd_test'], ['Live on Google Play', 'd_live']] },
    players: { n: '06', name: 'First 100 players', open: true, x: 91, y: 50, checks: [['100 people play it', 'p_until'], ['Reviews average 4 stars', 'p_until']] },
  };
  // Pieces: the dependency graph inside the stages. deps: what must be done first.
  // A piece with q stops for you (an idea if idea: true).
  const P = {
    y_draft: { s: 'style', t: 'Draft three looks' },
    y_pick: { s: 'style', t: 'Your style', deps: ['y_draft'], q: 'Which of these is your game?', choices: [() => pic('opt', S, 0.3, 0.5, 2.2, 1), () => pic('opt', G, 0.3, 0.5, 2.2, 1), () => pic('opt px', 'pixel.png', 0.3, 0.5, 2.2, 1)], pick: 1 },
    y_all: { s: 'style', t: 'Redo every drawing', deps: ['y_pick'] },

    c_chars: { s: 'build', t: 'Paint the characters', deps: ['y_all'] },
    c_world: { s: 'build', t: 'Paint the world', deps: ['y_all'] },
    c_sound: { s: 'build', t: 'Music and sound', deps: ['y_pick'] },
    l_lay: { s: 'build', t: 'Lay out 8 levels', deps: ['c_chars', 'c_world'] },
    l_ctl: { s: 'build', t: 'Write the controls', deps: ['l_lay'] },
    l_mix: { s: 'build', t: 'Put in the sound', deps: ['l_lay', 'c_sound'] },

    t_run: { s: 'playtest', t: 'Test-play, 200 runs', deps: ['l_ctl', 'l_mix'] },
    t_hard: { s: 'playtest', t: 'Level 4', deps: ['t_run'], q: 'Most testers fail level 4. Make it easier, or keep it?', choices: ['Easier', 'Keep it'], pick: 0 },
    t_night: { s: 'playtest', t: 'Secret night level', deps: ['t_run'], idea: true, q: 'Add a secret night level, for players who finish all eight?', choices: ['Yes', 'Not now'], pick: 0, pic: () => pic('wide night', G, 0.36, 0.45, 2.6, 0.3) },
    t_retest: { s: 'playtest', t: 'Retune and test again', deps: ['t_hard', 't_night'] },

    s_icon: { s: 'store', t: 'Draw the icon', deps: ['y_all'] },
    s_text: { s: 'store', t: 'Write the store text', deps: ['y_pick'] },
    s_shots: { s: 'store', t: 'Store art, 5 phone sizes', deps: ['y_all'] },
    s_trailer: { s: 'store', t: 'Cut the trailer', deps: ['s_shots'] },
    s_page: { s: 'store', t: 'Put the page together', deps: ['s_icon', 's_text', 's_shots', 's_trailer'] },

    h_sign: { s: 'ship', t: 'Sign the build', deps: ['t_retest'] },
    h_forms: { s: 'ship', t: 'Privacy and age forms', deps: ['s_page'] },
    h_review: { s: 'ship', t: 'Apple review', deps: ['h_sign', 'h_forms'], fail: true },
    h_age: { s: 'ship', t: 'Age rating', deps: ['h_review'], q: 'Apple rejected it over the age rating. What is your answer?', choices: ['4+', '9+, no ads', '12+'], pick: 1 },
    h_resub: { s: 'ship', t: 'Fix and resubmit', deps: ['h_age'] },
    h_live: { s: 'ship', t: 'Released', deps: ['h_resub'] },

    d_port: { s: 'android', t: 'Port the controls', deps: ['t_retest'] },
    d_test: { s: 'android', t: 'Test on 6 phones', deps: ['d_port'] },
    d_page: { s: 'android', t: 'Google Play page', deps: ['s_page'] },
    d_live: { s: 'android', t: 'Released on Google Play', deps: ['d_test', 'd_page'] },

    p_count: { s: 'players', t: 'Count people playing', deps: ['h_live', 'd_live'] },
    p_free: { s: 'players', t: 'Night level free', deps: ['p_count'], idea: true, q: 'Give the night level free to the first 100 players?', choices: ['Yes', 'Not now'], pick: 0 },
    p_post: { s: 'players', t: 'Your trailer', deps: ['p_count'], q: 'Post the trailer from your own account?', choices: ['Post it', 'Not yet'], pick: 0 },
    p_until: { s: 'players', t: 'Until 100 people play', deps: ['p_free', 'p_post'], loop: 'p_count' },
  };
  // New work you can add midway. Whichever you pick becomes the added stage.
  const IDEAS = {
    android: { text: 'Also put it on Android.', name: 'Google Play', checks: ['Controls work on touch', 'Tested on 6 phones', 'Live on Google Play'], t: ['Port the controls', 'Test on 6 phones', 'Google Play page', 'Released on Google Play'] },
    lang: { text: 'Translate it into Spanish and Japanese.', name: 'Two languages', checks: ['Every line translated', 'Checked by native speakers', 'Live in both languages'], t: ['Pull out every line', 'Translate both languages', 'Store pages in both', 'Released in both'] },
    editor: { text: 'Let players make their own levels.', name: 'Level editor', checks: ['Players can build a level', 'Levels can be shared', 'Live in an update'], t: ['Design the editor', 'Build the editor', 'Share levels', 'Released as an update'] },
  };
  let idea = 'android';
  function applyIdea(k) {
    idea = k;
    const v = IDEAS[k];
    STAGES.android.name = v.name;
    STAGES.android.checks.forEach((c, i) => { c[0] = v.checks[i]; });
    ['d_port', 'd_test', 'd_page', 'd_live'].forEach((id, i) => { P[id].t = v.t[i]; });
    if (typeof nodes !== 'undefined' && nodes.android) {
      nodes.android.n.querySelector('.nname').textContent = v.name;
      nodes.android.checks.forEach(([li], i) => { li.lastChild.textContent = v.checks[i]; });
      nodes.android.n.dataset.idea = k;
    }
  }

  // The outcome's own done-when: one line per key phrase of the goal, each met when its last piece is done.
  const OUTS = [['The game from your page plays start to end', 't_retest', 1], ['It is live on the App Store', 'h_live', 2], ['100 people play it', 'p_until', 3]];

  // The open stage writes its own work as it goes: each new ticket is one more try at reaching 100.
  const TICKETS = ['Count people playing', 'Store search words', 'Write to 30 game sites', 'Post in 3 game forums', 'A clip for each level', 'Try a second icon', 'Answer every review', 'Write to 20 more sites', 'A daily challenge', 'Ask players to share', 'Night level free', 'Your trailer, posted', 'Thank the first 100', 'Weekly new level'];

  // Events, each with a weight (how much scroll it gets). Questions get the most: they are the moments.
  // A think event shows it working something out; its third field is what it is thinking about.
  const E = [];
  const ev = (w, ...e) => E.push({ w, e });
  // First, what done means for the whole goal. Only then, the stages.
  ev(0.6, 'outcomeOn');
  ev(3, 'think', 'outcome', ['Reading your goal', 'Writing what done means for all of it']);
  ev(1.5, 'out', 0); ev(1.5, 'out', 1); ev(1.5, 'out', 2);
  ev(3, 'think', 'outcome', ['Finding the stages that get there', 'Writing what done means for each']);
  ev(1.2, 'dock');
  ['style', 'build', 'playtest', 'store', 'ship', 'players'].forEach((s) => ev(0.9, 'plan', s));
  ev(1.8, 'select', 'style');
  ev(1, 'tick', 'y_draft');
  ev(3, 'think', 'style', ['Reading your notebook page', 'Drawing three looks from it', 'Only you can pick the look']);
  ev(2.4, 'ask', 'y_pick'); ev(2, 'answer', 'y_pick'); ev(0.8, 'close');
  ev(1, 'tick', 'y_all'); ev(0.8, 'tick', 'c_sound'); ev(0.8, 'tick', 'c_chars'); ev(0.8, 'tick', 'c_world');
  ev(0.8, 'tick', 'l_lay'); ev(0.6, 'tick', 's_icon'); ev(0.8, 'tick', 'l_ctl'); ev(0.6, 'tick', 's_shots'); ev(0.8, 'tick', 'l_mix'); ev(0.6, 'tick', 's_text');
  ev(1.8, 'select', 'playtest');
  ev(1, 'tick', 't_run');
  ev(3, 'think', 'playtest', ['Reading 200 test runs', 'Level 4 stops most testers', 'Easier or harder is your call']);
  ev(2.4, 'ask', 't_hard'); ev(2, 'answer', 't_hard'); ev(0.8, 'close');
  ev(3, 'think', 'playtest', ['Looking at what testers loved', 'Players want more after level 8', 'An idea for you']);
  ev(2.4, 'ask', 't_night'); ev(2, 'answer', 't_night'); ev(0.8, 'close');
  ev(0.8, 'tick', 's_trailer'); ev(0.8, 'tick', 's_page'); ev(1, 'tick', 't_retest');
  ev(2.2, 'add'); ev(1.8, 'typed'); ev(3.4, 'think', 'android', ['Reading the new work', 'It needs a tested game and a store page', 'It goes after Playtest and Store page']); ev(0.8, 'close'); ev(1.4, 'plan', 'android'); ev(1.8, 'select', 'android');
  ev(0.8, 'tick', 'h_sign'); ev(0.8, 'tick', 'h_forms'); ev(0.8, 'tick', 'd_port'); ev(0.8, 'tick', 'd_page');
  ev(1.4, 'fail', 'h_review');
  ev(3, 'think', 'ship', ['Reading why Apple said no', 'The age rating is unclear', 'It is your game, so it asks you']);
  ev(2.4, 'ask', 'h_age'); ev(2, 'answer', 'h_age'); ev(0.8, 'close');
  ev(0.8, 'tick', 'd_test'); ev(0.8, 'tick', 'h_resub'); ev(0.6, 'tick', 'h_review'); ev(0.8, 'tick', 'h_live'); ev(0.8, 'tick', 'd_live');
  ev(1.8, 'select', 'players');
  ev(1, 'tick', 'p_count', 6, 1);
  ev(0.9, 'grow', null, 9, 3); ev(0.9, 'grow', null, 14, 5); ev(0.9, 'grow', null, 22, 7);
  ev(3, 'think', 'players', ['22 people so far', 'Night level fans share it most', 'An idea for you']);
  ev(2.4, 'ask', 'p_free'); ev(2, 'answer', 'p_free'); ev(0.8, 'close', null, 31, 9);
  ev(0.9, 'grow', null, 38, 10);
  ev(3, 'think', 'players', ['Trying what works', 'Trailers from the maker do best', 'It is your account, so it asks']);
  ev(2.4, 'ask', 'p_post'); ev(2, 'answer', 'p_post'); ev(0.8, 'close', null, 58, 12);
  ev(0.9, 'grow', null, 74, 13); ev(0.9, 'grow', null, 88, 14); ev(1.2, 'count', null, 100, 14);
  ev(1.2, 'tick', 'p_until'); ev(3, 'end');
  const TOTAL = E.reduce((s, x) => s + x.w, 0);
  // Real time: each step takes hours or days. Scroll speed is the story's; these are the work's.
  const HOURS = { y_draft: 5, y_all: 20, c_sound: 18, c_chars: 30, c_world: 36, l_lay: 26, s_icon: 6, l_ctl: 12, s_shots: 8, l_mix: 8, s_text: 5, t_run: 30, s_trailer: 10, s_page: 6, t_retest: 14, h_sign: 2, h_forms: 3, d_port: 16, d_page: 5, d_test: 20, h_resub: 4, h_review: 40, h_live: 20, d_live: 26, p_count: 12, p_until: 30 };
  const evHours = ([t, id]) => (t === 'tick' ? HOURS[id] || 6 : t === 'fail' ? 36 : t === 'grow' ? 18 : t === 'count' ? 30 : t === 'think' ? 0.5 : t === 'plan' ? 0.2 : 0);
  const SIDS = {};
  Object.entries(P).forEach(([id, d]) => { (SIDS[d.s] = SIDS[d.s] || []).push(id); });
  const NCELLS = 14;
  const TOPY = 56; // below the timeline
  const fmtH = (h) => (h < 1 ? 'under 1 h' : h < 24 ? `${Math.round(h)} h` : `${Math.round((h / 24) * 2) / 2} day${h < 36 ? '' : 's'}`);

  // What each stage made, as a small picture under its group. d(id) tells whether a piece is done.
  const SPOTS = [[0.165, 0.5], [0.08, 0.6], [0.43, 0.52], [0.61, 0.55], [0.34, 0.72], [0.9, 0.3], [0.515, 0.35]];
  const cellsOf = (box, spots) => spots.map(([x, y]) => { const c = el('div', 'cell'); c.append(pic('a', S, x, y, 6, 1), pic('b', G, x, y, 6, 1)); box.append(c); return c; });
  const VIZ = {
    style(box) {
      const sw = [pic('sw', S, 0.3, 0.5, 2.2, 1), pic('sw', G, 0.3, 0.5, 2.2, 1), pic('sw px', 'pixel.png', 0.3, 0.5, 2.2, 1)];
      box.append(...sw);
      return (d) => sw.forEach((s, i) => { s.classList.toggle('on', d('y_draft')); s.classList.toggle('pick', d('y_pick') && i === 1); s.classList.toggle('off', d('y_pick') && i !== 1); s.classList.toggle('all', d('y_all')); });
    },
    playtest(box) {
      // Eight levels and how many testers finish each; the line is "most". Level 4 starts red.
      const pass = [96, 92, 88, 38, 84, 81, 77, 72, 70];
      const bars = Array.from({ length: 9 }, () => { const b = el('i', 'lb'); box.append(b); return b; });
      box.append(el('span', 'target'));
      return (d) => bars.forEach((b, i) => {
        const shown = i < 8 ? d('l_lay') : d('t_night');
        const tested = d('t_run');
        const h = i === 3 && d('t_retest') ? 81 : pass[i];
        b.style.height = shown ? (tested ? `${h}%` : '14%') : '0';
        b.className = `lb${tested ? ' tested' : ''}${tested && i === 3 && !d('t_retest') ? ' bad' : ''}${i === 8 ? ' night' : ''}`;
      });
    },
    store(box) {
      const icon = pic('icon', G, 0.365, 0.41, 9, 1);
      const shots = [[0.165, 0.5], [0.36, 0.42], [0.62, 0.5], [0.88, 0.4], [0.3, 0.6]].map(([x, y]) => pic('phone', G, x, y, 3.2, 2));
      const film = el('div', 'film');
      for (let i = 0; i < 5; i++) film.append(pic('fr', G, 0.1 + i * 0.2, 0.45, 3, 0.6));
      box.append(icon, ...shots, film);
      return (d) => {
        icon.classList.toggle('on', d('s_icon'));
        shots.forEach((p) => p.classList.toggle('on', d('s_shots')));
        film.classList.toggle('on', d('s_trailer'));
      };
    },
    ship(box) {
      const stops = ['Build', 'Forms', 'Review', 'Live'].map((t) => { const s = el('div', 'stop'); s.append(el('i'), el('span', null, t)); box.append(s); return s; });
      return (d, st) => {
        stops[0].className = `stop${d('h_sign') ? ' ok' : ''}`;
        stops[1].className = `stop${d('h_forms') ? ' ok' : ''}`;
        stops[2].className = `stop${d('h_review') ? ' ok' : st.failed.h_review ? ' bad' : ''}`;
        stops[3].className = `stop${d('h_live') ? ' ok' : ''}`;
      };
    },
    android(box) {
      const phones = Array.from({ length: 6 }, () => { const p = el('i', 'aph'); box.append(p); return p; });
      const badge = el('span', 'play', '▶');
      box.append(badge);
      return (d) => {
        phones.forEach((p) => { p.classList.toggle('on', d('d_port')); p.classList.toggle('ok', d('d_test')); });
        badge.classList.toggle('on', d('d_live'));
      };
    },
    players(box) {
      // The number, and the tickets it keeps writing for itself until the number is reached.
      const num = el('b', 'num', '0');
      const goal = el('span', 'of', 'of 100 playing');
      const head = el('div', 'phead'); head.append(num, goal);
      const grid = el('div', 'tix');
      const chips = TICKETS.map((t) => { const c = el('i', 'tk'); c.title = t; grid.append(c); return c; });
      const latest = el('span', 'latest');
      box.append(head, grid, latest);
      return (d, st) => {
        num.textContent = String(st.count);
        num.classList.toggle('met', st.count >= 100);
        const end = st.count >= 100;
        chips.forEach((c, i) => { c.classList.toggle('on', i < st.tix); c.classList.toggle('ok', end || i < st.tix - 2); });
        latest.textContent = st.tix && !end ? `+ ${TICKETS[st.tix - 1]}` : end ? `${st.tix} tickets it wrote itself` : '';
        latest.classList.toggle('new', st.lastGrow);
      };
    },
  };

  const story = document.querySelector('.story');
  const stage = story.querySelector('.stage');

  // Top: the goal you wrote.
  const top = el('div', 'top');
  const goal = el('p', 'goal');
  const goalText = el('span'), caret = el('span', 'caret');
  goal.append(goalText, caret);
  top.append(el('span', 'who', 'Your goal'), goal);
  goal.replaceChildren(goalText);
  goalSpans(goalText).forEach(([s, t]) => { s.textContent = t; s.classList.add('on'); });
  // The composer: where you write the goal, large, before anything else is on screen.
  const comp = el('div', 'composer');
  const cText = el('span', 'ctext');
  const cSpans = goalSpans(cText);
  const cField = el('p', 'cfield');
  cField.append(cText, caret);
  const cBar = el('div', 'cbar');
  const start = el('span', 'cstart', 'Start  ⏎');
  const hint = el('span', 'chint');
  cBar.append(hint, start);
  const FOUND = [['a game', 1], ['a store listing', 2], ['100 players', 3]];
  comp.append(el('span', 'clbl', 'New goal'), cField, cBar);

  // The window: a title bar, the node canvas, and the inspector.
  const win = el('div', 'win');
  const bar = el('div', 'titlebar');
  const lights = el('span', 'lights');
  lights.append(el('i'), el('i'), el('i'));
  const clock = el('span', 'clock'), doing = el('span', 'doing');
  const sun = el('span', 'sun');
  bar.append(lights, el('span', 'wtitle', 'Outcome Factory — The Climb'), doing, sun, clock);
  // A toolbar, like any node editor.
  const tools = el('div', 'toolbar');
  const addBtn = el('span', 'tbtn add', '+ Add work');
  const views = el('span', 'tseg');
  views.append(el('span', 'on', 'Graph'), el('span', null, 'List'), el('span', null, 'Timeline'));
  tools.append(addBtn, views, el('span', 'tsp'), el('span', 'tbtn tfit', 'Fit'), el('span', 'tzoom', '100%'));
  const body = el('div', 'wbody');
  const canvas = el('div', 'canvas');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('wires');
  canvas.append(svg);
  const insp = el('aside', 'inspector');
  const nowList = el('ul', 'now');
  const stats = el('div', 'stats');
  const itN = el('b', null, '0'), youN = el('b', 'you', '0');
  const s1 = el('div'); s1.append(itN, el('span', null, 'tickets it closed on its own'));
  const s2 = el('div'); s2.append(youN, el('span', null, 'times it came back to you'));
  const daysN = el('b', null, '0');
  const s3 = el('div'); s3.append(daysN, el('span', null, 'days since you pressed Start'));
  stats.append(s3, s1, s2);
  // Selected: the node you clicked, opened into its pieces.
  const selBox = el('div', 'sel');
  insp.append(el('p', 'ilbl', 'Running now'), nowList, el('p', 'ilbl', 'Selected'), selBox, el('p', 'ilbl', 'So far'), stats);
  body.append(canvas, insp);
  // The cursor: you, moving through the app.
  const cursor = el('div', 'cursor');
  cursor.innerHTML = '<i class="ring"></i><svg width="18" height="22" viewBox="0 0 18 22"><path d="M1.5 1.5 L1.5 17 L5.6 13.2 L8.4 19.8 L11 18.7 L8.3 12.2 L14 12.2 Z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  const ring = cursor.querySelector('.ring');
  win.append(bar, tools, body, cursor);
  const mini = el('div', 'minimap');

  // One node per stage: header, a preview of what it made, what done means, and how far along it is.
  const nodes = {};
  Object.entries(STAGES).forEach(([id, d]) => {
    const n = el('div', `gnode${d.added ? ' added' : ''}`);
    n.style.left = `${d.x}%`;
    n.style.top = `${d.y}%`;
    if (d.sk) n.classList.add('sk');
    const head = el('div', 'nhead');
    const ntime = el('span', 'ntime');
    head.append(el('span', 'nnum', d.n), d.sk ? el('span', 'skl') : el('span', 'nname', d.name), ntime, el('span', 'nstate'));
    const viz = el('div', d.sk ? 'viz skv' : `viz v-${id}`);
    const prm = el('div', 'params');
    const r1 = el('div', 'dw');
    const dk = el('span', 'k');
    dk.append(el('span', null, d.open ? 'Until' : 'Done when'), el('span', 'met', '✓ Met'));
    const checks = [];
    if (d.sk) r1.append(el('span', 'skl a'), el('span', 'skl b'), el('span', 'skl c'));
    else {
      const ul = el('ul', 'checks');
      d.checks.forEach(([t, pid]) => { const li = el('li'); li.append(el('i'), el('span', null, t)); ul.append(li); checks.push([li, pid]); });
      r1.append(dk, ul);
    }
    const fill = el('i'), frac = el('span', 'frac');
    dk.firstChild.after(frac);
    prm.append(r1);
    // Tickets: the stage's work as a grid of cells. Claude hops from cell to cell, checking each off.
    const cells = el('div', 'cells');
    const cl = [];
    if (id !== 'players') for (let i = 0; i < NCELLS; i++) { const c = el('i', 'cell2'); cells.append(c); cl.push(c); }
    const claude = el('span', 'claude', '✳');
    cells.append(claude);
    n.append(head, viz, prm, cells, el('i', 'port in'), el('i', 'port out'));
    if (d.open) n.append(el('span', 'loop', '↻'));
    canvas.append(n);
    const mm = el('i');
    mm.style.left = `${d.x}%`;
    mm.style.top = `${d.y}%`;
    mini.append(mm);
    n.mm = mm;
    const ids = Object.keys(P).filter((pid) => P[pid].s === id);
    nodes[id] = { d, n, cells, cl, claude, hopAt: -1, ntime, fill, frac, dw: r1, ids, checks, paint: d.sk ? () => {} : VIZ[id](viz) };
  });
  mini.append(el('span', 'view'));
  canvas.append(mini);
  // Wires: one per stage that waits on another.
  const pairs = new Set();
  Object.values(P).forEach((d) => (d.deps || []).forEach((dep) => { if (P[dep].s !== d.s) pairs.add(`${P[dep].s}>${d.s}`); }));
  const wires = [...pairs].map((k) => {
    const [a, b] = k.split('>');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    svg.append(p);
    return { a, b, p };
  });
  const loopWire = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  loopWire.classList.add('loopw');
  svg.append(loopWire);

  // When it needs you, a node opens beside the stage that asks, joined to it by a wire. The rest steps back.
  const qn = el('div', 'qnode');
  const qhead = el('div', 'nhead');
  const qbody = el('div', 'qbody');
  const qtail = el('i', 'qtail');
  qn.append(qhead, qbody, qtail);
  const askWire = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  askWire.classList.add('askw');
  svg.append(askWire);
  function buildMoment(m) {
    qhead.replaceChildren();
    qbody.replaceChildren();
    if (m.kind === 'add') {
      qn.dataset.kind = 'add';
      qhead.append(el('span', 'nname', 'New work'), el('span', 'qwhere', 'You add it, any time'));
      const field = el('div', 'field');
      field.append(el('span', 'typed', IDEAS[idea].text), el('span', 'caret'));
      const ideas = el('div', 'ideas');
      ideas.append(el('span', 'ilbl2', 'Ideas for this goal'));
      Object.entries(IDEAS).forEach(([k, v]) => { const b = el('span', `idea${k === idea ? ' pick' : ''}`, v.text); b.dataset.k = k; ideas.append(b); });
      const r1 = el('div', 'prm placed');
      r1.append(el('span', 'k', 'Goes after'), el('span', 'v', '03 Playtest · 04 Store page'));
      const r2 = el('div', 'prm placed');
      r2.append(el('span', 'k', 'Broken into'), el('span', 'v', '4 pieces'));
      qbody.append(field, ideas);
      const sub = el('div', 'qsubmit');
      sub.append(el('span', 'qadd', 'Add to the goal'));
      qbody.append(r1, r2, sub);
      return;
    }
    const d = P[m.id], s = STAGES[d.s];
    qn.dataset.kind = d.idea ? 'idea' : 'ask';
    qhead.append(el('span', 'nname', d.idea ? 'It has an idea' : 'It needs you'), el('span', 'qwhere', `${s.n} ${s.name}`));
    qbody.append(el('p', 'mq', d.q));
    if (d.pic) qbody.append(d.pic());
    const imgs = typeof d.choices[0] === 'function';
    const row = el('div', 'prm');
    const seg = el('div', imgs ? 'thumbs' : 'seg');
    d.choices.forEach((c, j) => {
      const b = imgs ? c() : el('span', null, c);
      b.classList.add('mchoice');
      if (j === d.pick) b.classList.add('pick');
      seg.append(b);
    });
    if (imgs) qbody.append(seg);
    else { row.append(el('span', 'k', 'Your answer'), seg); qbody.append(row); }
  }
  let shownMoment = '';
  let lastScripted = null;

  canvas.append(qn);
  // Claude hops to a cell; each new cell retriggers the hop.
  function moveClaude(x, cell) {
    if (!cell) return;
    const cb = x.n.getBoundingClientRect(), r = cell.getBoundingClientRect();
    const left = r.left - cb.left + r.width / 2, top = r.top - cb.top;
    const key = `${Math.round(left)},${Math.round(top)}`;
    if (x.hopAt === key) return;
    x.hopAt = key;
    x.claude.style.left = `${left}px`;
    x.claude.style.top = `${top}px`;
    x.claude.classList.remove('hop');
    void x.claude.offsetWidth;
    x.claude.classList.add('hop');
  }

  // The outcome node: the whole goal's done-when, written before any stage.
  const onode = el('div', 'onode');
  const ohead = el('div', 'nhead');
  ohead.append(el('span', 'nname', 'Outcome'), el('span', 'qwhere', 'Done when'));
  const olist = el('ul', 'olist');
  const oItems = OUTS.map(([t, , k]) => { const li = el('li'); li.append(el('i'), el('span', `hl k${k} on`, t)); olist.append(li); return li; });
  onode.append(ohead, olist);
  canvas.append(onode);
  // Docked under the goal line for the rest of the run, ticking as each is met.
  const outs = el('ul', 'outs');
  const dItems = OUTS.map(([t, , k]) => { const li = el('li'); li.append(el('i'), el('span', `hl k${k} on`, t)); outs.append(li); return li; });
  outs.prepend(el('li', 'olbl', 'Done when'));
  top.append(outs);

  // Time passing: shown while a long step runs.
  // The timeline: one track for the whole run, day by day. It only moves forward, and stays put.
  const TOTAL_H = E.reduce((s, x) => s + evHours(x.e), 0);
  const NDAYS = Math.ceil((21 + TOTAL_H) / 24);
  const tl = el('div', 'timeline');
  const tday = el('b', 'tday', 'Day 1');
  const track = el('div', 'track');
  const tfill = el('i', 'tfill');
  track.append(tfill);
  for (let i = 1; i < NDAYS; i++) { const t = el('i', 'tick'); t.style.left = `${(i * 24 - 21) / TOTAL_H * 100}%`; track.append(t); }
  const tknob = el('i', 'tknob');
  track.append(tknob);
  const twhat = el('span', 'twhat');
  tl.append(tday, track, twhat);
  canvas.append(tl);
  // Thinking: shown while it works something out.
  // The thinking bubble: what it is working out, one step at a time, above the node it is about.
  const think = el('div', 'think');
  const thead = el('div', 'thead');
  const tdots = el('span', 'tdots'); tdots.append(el('i'), el('i'), el('i'));
  const twhere = el('span', 'twhere');
  thead.append(tdots, el('span', 'tlbl', 'Thinking'), twhere);
  const tsteps = el('ul', 'tsteps');
  think.append(thead, tsteps, el('i', 'tail'));
  canvas.append(think);
  let thinkKey = '';
  const hhead = stage.querySelector('.hhead');
  const heads = el('div', 'heads');
  heads.append(hhead, top);
  stage.append(heads, win, comp);
  const tryBtn = hhead.querySelector('.try');

  // Replay events up to point u (in weight units).
  function replay(u) {
    const st = { onode: 0, outs: 0, docked: 0, hour: 0, sStart: {}, sEnd: {}, plan: {}, done: {}, asked: {}, failed: {}, moment: null, count: 0, tix: 0, lastGrow: false, visits: 0, steps: 0, sel: null, prevSel: null, anchor: 'rest', from: 'rest', cur: null };
    let acc = 0;
    for (const { w, e } of E) {
      if (acc >= u) break;
      const start = acc;
      acc += w;
      const [t, id, val, tix] = e;
      st.cur = { t, id, f: clamp((u - start) / w), h: evHours(e) };
      const h0 = st.hour;
      st.hour += st.cur.h * st.cur.f;
      if ((t === 'tick' || t === 'fail') && P[id] && st.sStart[P[id].s] == null) st.sStart[P[id].s] = h0;
      st.from = st.anchor;
      if (t === 'select') { st.prevSel = st.sel; st.sel = id; st.anchor = 'node:' + id; }
      if (t === 'ask' || t === 'answer') st.anchor = 'pick';
      if (t === 'add') st.anchor = 'add';
      if (t === 'typed') st.anchor = 'field';
      if (t === 'close') st.anchor = 'rest';
      if (t === 'plan') st.plan[id] = 1;
      if (t === 'outcomeOn') st.onode = 1;
      if (t === 'out') st.outs = id + 1;
      if (t === 'dock') st.docked = 1;
      if (t === 'tick') { st.done[id] = 1; st.steps++; }
      if (t === 'fail') st.failed[id] = 1;
      if (t === 'ask') { st.moment = { kind: 'ask', id, answered: false }; st.asked[id] = 1; }
      if (t === 'answer') { st.moment.answered = true; st.done[id] = 1; st.visits++; }
      if (t === 'add') st.moment = { kind: 'add', typed: false };
      if (t === 'typed') st.moment.typed = true;
      if (t === 'close') st.moment = null;
      if (typeof val === 'number') st.count = val;
      if (tix != null) st.tix = tix;
      st.lastGrow = t === 'grow';
      if (t === 'think') st.think = { id, steps: val };
      if (t === 'tick' && P[id]) { const s = P[id].s; if (st.sEnd[s] == null && SIDS[s].every((x) => st.done[x])) st.sEnd[s] = st.hour; }
    }
    return st;
  }
  // A piece is running when it is not done and everything it depends on is done.
  const ready = (st, id) => !st.done[id] && (P[id].deps || []).every((d) => st.done[d]);

  function layout(st, live) {
    const box = canvas.getBoundingClientRect();
    svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    const port = (id, side) => {
      const r = nodes[id].n.querySelector(`.port.${side}`).getBoundingClientRect();
      return { x: r.left + r.width / 2 - box.left, y: r.top + r.height / 2 - box.top };
    };
    wires.forEach((w) => {
      const shown = st.plan[w.a] && st.plan[w.b];
      w.p.setAttribute('class', `${shown ? 'shown' : ''}${live[w.a] ? ' live' : ''}${live[w.b] === 'working' && live[w.a] ? ' flow' : ''}`);
      if (!shown) return;
      const a = port(w.a, 'out'), b = port(w.b, 'in');
      const dx = Math.max(40, (b.x - a.x) / 2);
      w.p.setAttribute('d', `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`);
    });
    // The last stage feeds itself until its number is reached.
    const pl = nodes.players.n.getBoundingClientRect();
    const o = port('players', 'out'), i = port('players', 'in');
    const y = pl.bottom - box.top + 28;
    loopWire.setAttribute('d', `M${o.x},${o.y} C${o.x + 22},${o.y} ${o.x + 22},${y} ${(o.x + i.x) / 2},${y} S${i.x - 40},${i.y} ${i.x},${i.y}`);
    loopWire.classList.toggle('shown', !!st.plan.players);
    loopWire.classList.toggle('flow', live.players === 'working');

    // The asking node: beside its stage, on whichever side has room.
    const m = st.moment;
    askWire.classList.toggle('shown', !!m);
    if (!m) return;
    const anchor = nodes[m.kind === 'add' ? 'android' : P[m.id].s].n.getBoundingClientRect();
    const W = box.width, H = box.height, qw = qn.offsetWidth, qh = qn.offsetHeight;
    const a = { l: anchor.left - box.left, r: anchor.right - box.left, t: anchor.top - box.top, b: anchor.bottom - box.top };
    let x, qy0, ax, qx;
    if (m.kind === 'add') {
      // New work opens by the button you pressed; then a wire finds where it belongs.
      x = 14; qy0 = TOPY;
      qn.classList.remove('below', 'side-r', 'side-l');
      const placing = qn.classList.contains('placing');
      askWire.classList.toggle('shown', placing);
      const sx = x + qw, sy = qy0 + qh / 2, tx = a.l, ty = a.t + 11;
      askWire.setAttribute('d', `M${sx},${sy} C${sx + 120},${sy} ${tx - 120},${ty} ${tx},${ty}`);
    } else {
      // A question is the node speaking: a bubble on the node itself, above it or below it.
      askWire.classList.remove('shown');
      const cx = (a.l + a.r) / 2;
      x = Math.max(10, Math.min(W - qw - 10, cx - qw / 2));
      const above = a.t - qh - 16 >= TOPY, below = a.b + qh + 16 <= H - 8;
      let side = '';
      if (above) qy0 = a.t - qh - 14;
      else if (below) qy0 = a.b + 14;
      else {
        // No room above or below: the bubble sits beside the node, tail pointing at it.
        side = a.r + 14 + qw <= W - 10 ? 'right' : 'left';
        x = side === 'right' ? a.r + 14 : a.l - 14 - qw;
        qy0 = Math.max(TOPY, Math.min(H - qh - 8, (a.t + a.b) / 2 - qh / 2));
      }
      qn.classList.toggle('below', !above && below);
      qn.classList.toggle('side-r', side === 'right');
      qn.classList.toggle('side-l', side === 'left');
      if (side) { qtail.style.left = ''; qtail.style.top = `${Math.max(14, Math.min(qh - 20, (a.t + a.b) / 2 - qy0))}px`; }
      else { qtail.style.top = ''; qtail.style.left = `${Math.max(16, Math.min(qw - 16, cx - x))}px`; }
    }
    qn.style.left = `${x}px`;
    qn.style.top = `${qy0}px`;
  }

  function clockText(hours) {
    // From 9 pm on day one, when you pressed Start.
    const minutes = 21 * 60 + hours * 60;
    const day = 1 + Math.floor(minutes / (24 * 60));
    const m = Math.floor(minutes % (24 * 60));
    const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0');
    return `Day ${day} · ${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'am' : 'pm'}`;
  }

  const root = document.documentElement;
  function render(p) {
    let left = Math.round(GOAL.length * clamp(p / TYPED));
    cSpans.forEach(([s, t, k]) => {
      s.textContent = t.slice(0, Math.max(0, left));
      left -= t.length;
      if (k) s.classList.toggle('on', p >= HL[k - 1]);
    });
    const found = FOUND.filter((f, i) => p >= HL[i]);
    const hsig = String(found.length);
    if (hint.dataset.sig !== hsig) {
      hint.dataset.sig = hsig;
      hint.replaceChildren();
      if (!found.length) hint.textContent = 'Write the outcome, not the steps.';
      else {
        hint.append('Reading it: ');
        found.forEach(([t, k], i) => { if (i) hint.append(', '); hint.append(el('b', `hl k${k} on`, t)); });
      }
    }
    caret.style.visibility = p < PRESS ? 'visible' : 'hidden';
    start.classList.toggle('ready', p >= TYPED);
    start.classList.toggle('press', p >= PRESS && p < PRESS + 0.006);
    stage.classList.toggle('intro', p < PRESS + 0.006);
    const q = clamp((p - TYPE_END) / (1 - TYPE_END));
    const st = replay(q * TOTAL);
    const m = st.moment;
    const started = Object.keys(st.done).length > 0 || !!m;

    const running = Object.keys(P).filter((id) => st.plan[P[id].s] && started && ready(st, id) && !P[id].q && !st.failed[id]);
    const d = (id) => !!st.done[id];
    const live = {};
    Object.entries(nodes).forEach(([sid, x]) => {
      const doneN = x.ids.filter((id) => st.done[id]).length;
      const all = doneN === x.ids.length;
      const working = !all && (doneN > 0 || x.ids.some((id) => running.includes(id)));
      const waiting = m && m.id && P[m.id].s === sid && !m.answered;
      live[sid] = all ? 'done' : working ? 'working' : '';
      const c = x.n.classList;
      c.toggle('in', !!st.plan[sid]);
      c.toggle('working', working);
      c.toggle('done', all);
      c.toggle('waiting', !!waiting);
      c.toggle('failed', x.ids.some((id) => st.failed[id] && !st.done[id]));
      // Ticket cells: checked as the stage's work is done; Claude sits on the next one.
      const sc = st.cur || {};
      const part = sc.t === 'tick' && P[sc.id] && P[sc.id].s === sid ? 1 - sc.f : 0;
      const fr = sid === 'players' ? 0 : Math.max(0, (doneN - part) / x.ids.length);
      const checked = Math.floor(fr * NCELLS + 1e-6);
      x.cl.forEach((c, i) => c.classList.toggle('ok', i < checked));
      let at = -1;
      if (sid === 'players') {
        const tk = x.n.querySelectorAll('.tk.on');
        at = st.count >= 100 ? -1 : tk.length - 1;
        if (at >= 0) moveClaude(x, tk[at]);
      } else if (working && checked < NCELLS) { at = checked; moveClaude(x, x.cl[at]); }
      x.claude.classList.toggle('on', at >= 0 && working);
      const s0 = st.sStart[sid], s1 = st.sEnd[sid];
      x.ntime.textContent = s0 == null ? '' : s1 != null ? fmtH(s1 - s0) : fmtH(st.hour - s0);
      x.ntime.classList.toggle('run', s0 != null && s1 == null);
      x.frac.textContent = sid === 'players' ? `${st.count} of 100` : x.checks.length ? `${x.checks.filter(([, pid]) => st.done[pid]).length} of ${x.checks.length}` : '';
      x.checks.forEach(([li, pid]) => li.classList.toggle('ok', !!st.done[pid]));
      x.paint(d, st);
      x.n.mm.className = x.n.className.replace('gnode', '');
    });
    const focus = m ? (m.kind === 'add' ? 'android' : P[m.id].s) : '';
    Object.entries(nodes).forEach(([sid, x]) => x.n.classList.toggle('focus', sid === focus));
    const cur = st.cur || {};
    const qOn = !!m;
    const thinking = cur.t === 'think' ? st.think : null;
    if (thinking && thinking.id === 'android' && !st.plan.android) thinking.ghost = true;
    qn.classList.toggle('placing', !!(thinking && m && m.kind === 'add'));
    nodes.android.n.classList.toggle('ghost', !!(thinking && thinking.id === 'android' && !st.plan.android));
    think.classList.toggle('on', !!thinking);
    bar.classList.toggle('thinking', !!thinking);
    qn.classList.toggle('on', qOn);
    addBtn.classList.toggle('active', !!m && m.kind === 'add');
    canvas.classList.toggle('dim', !!m);
    if (m) {
      const key = m.kind === 'add' ? 'add' : m.id;
      if (key !== shownMoment) { buildMoment(m); shownMoment = key; }
      qn.classList.toggle('answered', !!m.answered);
      qn.classList.toggle('typed', !!m.typed);
    }
    layout(st, live);
    Object.entries(nodes).forEach(([sid, x]) => x.n.classList.toggle('thinking', !!thinking && thinking.id === sid));
    onode.classList.toggle('on', !!st.onode && !st.docked);
    onode.classList.toggle('thinking', !!thinking && thinking.id === 'outcome');
    oItems.forEach((li, i) => li.classList.toggle('shown', i < st.outs));
    outs.classList.toggle('on', !!st.docked);
    dItems.forEach((li, i) => li.classList.toggle('ok', !!st.done[OUTS[i][1]]));
    if (thinking) {
      const key = thinking.id + thinking.steps[0];
      if (key !== thinkKey) {
        thinkKey = key;
        tsteps.replaceChildren(...thinking.steps.map((t) => { const li = el('li'); li.append(el('i'), el('span', null, t)); return li; }));
        twhere.textContent = thinking.id === 'outcome' ? 'Outcome' : thinking.id ? `${STAGES[thinking.id].n} ${STAGES[thinking.id].name}` : '';
      }
      const n = thinking.steps.length, at = Math.min(n - 1, Math.floor(cur.f * n * 1.1));
      [...tsteps.children].forEach((li, i) => { li.className = i < at ? 'done' : i === at ? 'cur' : 'later'; });
      const cb = canvas.getBoundingClientRect();
      think.classList.toggle('center', !thinking.id);
      if (!thinking.id) { think.style.left = `${cb.width / 2}px`; think.style.top = `${cb.height / 2}px`; }
      else {
        const r = (thinking.id === 'outcome' ? onode : nodes[thinking.id].n).getBoundingClientRect();
        const below = r.top - cb.top < think.offsetHeight + 30;
        think.classList.toggle('below', below);
        think.style.left = `${Math.max(think.offsetWidth / 2 + 10, Math.min(cb.width - think.offsetWidth / 2 - 10, r.left + r.width / 2 - cb.left))}px`;
        think.style.top = below ? `${r.bottom - cb.top + 16}px` : `${r.top - cb.top - 16}px`;
      }
    }

    // The inspector: what is running right now, by name.
    const want = m && m.kind === 'ask' && !m.answered ? [['ask', P[m.id].t, STAGES[P[m.id].s].n]] : [];
    const rows = want.concat(running.slice(0, 5).map((id) => ['run', P[id].t, STAGES[P[id].s].n]));
    const sig = rows.map((r) => r.join()).join('|');
    if (nowList.dataset.sig !== sig) {
      nowList.dataset.sig = sig;
      nowList.replaceChildren(...rows.map(([k, t, n]) => { const li = el('li', k); li.append(el('i'), el('span', 'nm', t), el('span', 'st', n)); return li; }));
      if (!rows.length) nowList.append(el('li', 'idle', p > TYPE_END ? (st.done.p_until ? 'Nothing. Done.' : 'Planning') : ''));
    }
    // Selected node: its pieces, each with its state.
    const scripted = cur.t === 'select' && cur.f < 0.55 ? st.prevSel : st.sel;
    if (scripted !== lastScripted) { lastScripted = scripted; userSel = null; }
    const sel = userSel || scripted;
    Object.entries(nodes).forEach(([sid, x]) => x.n.classList.toggle('selected', sid === sel));
    const sRows = sel ? nodes[sel].ids.map((id) => {
      const k = st.done[id] ? 'ok' : st.failed[id] ? 'bad' : m && m.id === id && !m.answered ? 'ask' : running.includes(id) ? 'run' : '';
      return [k, P[id].t];
    }) : [];
    const ssig = sel + sRows.map((r) => r.join()).join('|');
    if (selBox.dataset.sig !== ssig) {
      selBox.dataset.sig = ssig;
      selBox.replaceChildren();
      if (!sel) selBox.append(el('p', 'idle', 'Nothing selected'));
      else {
        const s = STAGES[sel];
        selBox.append(el('p', 'sname', `${s.n} ${s.name}`), el('p', 'sdw', `${s.open ? 'Until' : 'Done when'}: ${(s.checks || []).map((c) => c[0].toLowerCase()).join(', ')}`));
        const ul = el('ul', 'pieces');
        sRows.forEach(([k, t]) => { const li = el('li', k); li.append(el('i'), el('span', null, t)); ul.append(li); });
        selBox.append(ul);
      }
    }
    itN.textContent = String(st.steps);
    youN.textContent = String(st.visits);


    clock.textContent = p > TYPE_END ? clockText(st.hour) : '';
    const hod = (21 + st.hour) % 24;
    sun.textContent = p > TYPE_END ? (hod >= 6 && hod < 19 ? '☀' : '☾') : '';
    daysN.textContent = String(Math.floor(st.hour / 24));
    // The timeline: where the run is, out of all its days.
    const tp = Math.min(1, st.hour / TOTAL_H);
    tl.classList.toggle('on', p > TYPE_END);
    tday.textContent = `Day ${1 + Math.floor((21 + st.hour) / 24)}`;
    tfill.style.width = `${tp * 100}%`;
    tknob.style.left = `${tp * 100}%`;
    const longStep = (cur.t === 'tick' || cur.t === 'fail' || cur.t === 'grow' || cur.t === 'count') && cur.h >= 8;
    if (longStep) twhat.textContent = `${cur.t === 'fail' ? 'Apple review' : cur.t === 'grow' || cur.t === 'count' ? 'Finding players' : P[cur.id].t} · ${fmtH(cur.h)}`;
    else if (m) twhat.textContent = m.kind === 'add' ? 'You add work' : 'Waiting on you';
    else if (st.done.p_until) twhat.textContent = 'Done';
    doing.textContent = st.done.p_until ? '✓ Live, and 100 people playing'
      : thinking ? 'Thinking'
      : m && m.kind === 'add' ? 'You add work'
      : m ? (m.answered ? 'Carrying on' : 'Waiting on you')
      : running.length ? `${running.length} running`
      : p > TYPE_END ? 'Planning' : '';
    bar.classList.toggle('waiting', !!(m && !m.answered && m.kind !== 'add'));
    bar.classList.toggle('live', !!st.done.p_until);
  }

  // The cursor: computed from the scroll, so it always lands in the same place.
  const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
  const lerp = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
  let pressed = null;
  function moveCursor(st, p) {
    const wb = win.getBoundingClientRect(), cb = canvas.getBoundingClientRect();
    const mid = (e, dx = 0.5, dy = 0.5) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width * dx - wb.left, y: r.top + r.height * dy - wb.top }; };
    const rest = { x: cb.left - wb.left + cb.width * 0.56, y: cb.top - wb.top + cb.height * 0.93 };
    const at = (a) => {
      if (a === 'pick') { const e = qn.querySelector('.mchoice.pick'); return e ? mid(e) : rest; }
      if (a === 'field') { const e = qn.querySelector('.field'); return e ? mid(e, 0.85, 0.6) : rest; }
      if (a === 'add') return mid(addBtn);
      if (a.startsWith('node:')) return mid(nodes[a.slice(5)].n.querySelector('.nhead'), 0.4);
      return rest;
    };
    const c = st.cur || { t: '', f: 0 };
    const from = at(st.from);
    let pos = from, click = -1, target = null;
    if (c.t === 'ask') pos = lerp(from, at('pick'), ease(clamp((c.f - 0.4) / 0.6)));
    else if (c.t === 'answer') { pos = at('pick'); click = c.f / 0.4; target = qn.querySelector('.mchoice.pick'); }
    else if (c.t === 'close') pos = lerp(from, rest, ease(c.f));
    else if (c.t === 'add') { pos = lerp(from, at('add'), ease(clamp(c.f / 0.45))); click = (c.f - 0.45) / 0.3; target = addBtn; }
    else if (c.t === 'typed') pos = lerp(at('add'), at('field'), ease(clamp(c.f / 0.3)));
    else if (c.t === 'select') { const to = at('node:' + c.id); pos = lerp(from, to, ease(clamp(c.f / 0.5))); click = (c.f - 0.55) / 0.35; target = nodes[c.id].n; }
    cursor.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    cursor.classList.toggle('on', p > TYPE_END + 0.01 && !st.done.p_until);
    const k = click >= 0 && click < 1 ? click : -1;
    ring.style.opacity = k >= 0 ? String(1 - k) : '0';
    ring.style.transform = `translate(-50%, -50%) scale(${k >= 0 ? 0.3 + k * 1.4 : 0.3})`;
    const now = k >= 0 && k < 0.45 ? target : null;
    if (pressed !== now) { if (pressed) pressed.classList.remove('press'); if (now) now.classList.add('press'); pressed = now; }
  }

  // The guided run: it plays by itself and stops wherever only you can act.
  // Gates: Start, every answer, adding work, and sending it in. Nothing moves on until you click.
  const GATES = [{ p: PRESS, kind: 'start' }];
  {
    let acc = 0;
    E.forEach(({ w, e }) => {
      const at = TYPE_END + (1 - TYPE_END) * (acc / TOTAL);
      if (e[0] === 'answer') GATES.push({ p: at, kind: 'answer', id: e[1] });
      if (e[0] === 'add') GATES.push({ p: at, kind: 'add' });
      if (e[0] === 'typed') GATES.push({ p: at, kind: 'idea' });
      if (e[0] === 'think' && e[1] === 'android') GATES.push({ p: at, kind: 'submit' });
      acc += w;
    });
  }
  const PICKS = Object.fromEntries(Object.entries(P).filter(([, d]) => d.q).map(([id, d]) => [id, d.pick]));
  let started = false, play = 0, gi = 0, waiting = null, visible = false, last = 0, rafId = 0, userSel = null;

  const coach = el('div', 'coach');
  const coachText = el('span');
  coach.append(coachText, el('i', 'ctail'));
  const skip = el('button', 'skip', 'Skip to the end');
  const replayBtn = el('button', 'replay', 'Play it again');
  stage.append(coach);
  skip.className = 'tbtn skip'; replayBtn.className = 'tbtn replay';
  tools.insertBefore(replayBtn, tools.querySelector('.tsp').nextSibling);
  tools.insertBefore(skip, replayBtn);

  function release() { waiting = null; gi++; kick(); }
  function target() {
    if (!waiting) return null;
    if (waiting.kind === 'start') return start;
    if (waiting.kind === 'answer') return qn.querySelector('.seg, .thumbs');
    if (waiting.kind === 'add') return addBtn;
    if (waiting.kind === 'submit') return qn.querySelector('.qadd');
    if (waiting.kind === 'idea') return qn.querySelector('.ideas');
    return null;
  }
  const COACH = {
    start: 'Press Start to hand it the goal',
    add: 'Remembered something? Add it any time',
    submit: 'Send it. It finds the right place',
    idea: 'Pick an idea to add',
  };
  let pulsing = null;
  function placeCoach() {
    const t = target();
    if (pulsing !== t) { if (pulsing) pulsing.classList.remove('pulse'); if (t) t.classList.add('pulse'); pulsing = t; }
    coach.classList.toggle('on', !!t);
    if (!t) return;
    const d = waiting.kind === 'answer' ? P[waiting.id] : null;
    coachText.textContent = d ? (d.idea ? 'Its idea. Your call' : 'Only you can decide this. Pick one') : COACH[waiting.kind];
    const sb = stage.getBoundingClientRect(), r = t.getBoundingClientRect();
    const below = r.bottom - sb.top + 60 < sb.height;
    coach.classList.toggle('above', !below);
    const half = coach.offsetWidth / 2 + 10;
    coach.style.left = `${Math.max(half, Math.min(sb.width - half, r.left + r.width / 2 - sb.left))}px`;
    coach.querySelector('.ctail').style.left = `${r.left + r.width / 2 - sb.left - parseFloat(coach.style.left) + coach.offsetWidth / 2}px`;
    coach.style.top = below ? `${r.bottom - sb.top + 14}px` : `${r.top - sb.top - 14}px`;
  }

  function frame(ts) {
    rafId = 0;
    const dt = last ? Math.min(0.25, (ts - last) / 1000) : 0;
    last = ts;
    if (started && visible && !waiting && play < 1) {
      const speed = play < TYPE_END ? (play < TYPED ? 0.016 : 0.011) : (1.5 * (1 - TYPE_END)) / TOTAL;
      let np = play + speed * dt;
      const g = GATES[gi];
      if (g && np >= g.p) { np = g.p; waiting = g; }
      play = Math.min(1, np);
    }
    // Before Try it out, the window shows the finished run behind the hero text.
    render(started ? play : 1);
    placeCoach();
    stage.classList.toggle('ended', started && play >= 1);
    if (started && visible && !waiting && play < 1) rafId = requestAnimationFrame(frame);
    else last = 0;
  }
  function kick() { if (!rafId) rafId = requestAnimationFrame(frame); }

  start.addEventListener('click', () => { if (gi === 0 && play >= TYPED) { play = PRESS; waiting = GATES[0]; release(); } });
  addBtn.addEventListener('click', () => { if (waiting && waiting.kind === 'add') release(); });
  qn.addEventListener('click', (e) => {
    if (!waiting) return;
    if (waiting.kind === 'submit' && e.target.closest('.qadd')) { release(); return; }
    const ib = e.target.closest('.idea');
    if (waiting.kind === 'idea' && ib) {
      applyIdea(ib.dataset.k);
      qn.querySelector('.typed').textContent = IDEAS[idea].text;
      qn.querySelectorAll('.idea').forEach((b) => b.classList.toggle('pick', b === ib));
      release();
      return;
    }
    const c = e.target.closest('.mchoice');
    if (waiting.kind !== 'answer' || !c) return;
    const all = [...c.parentNode.children];
    P[waiting.id].pick = all.indexOf(c);
    all.forEach((b) => b.classList.toggle('pick', b === c));
    release();
  });
  // Click any node to open it in the inspector.
  canvas.addEventListener('click', (e) => {
    const n = e.target.closest('.gnode.in');
    if (!n) return;
    userSel = Object.keys(nodes).find((k) => nodes[k].n === n);
    selBox.dataset.sig = '';
    render(play);
  });
  tryBtn.addEventListener('click', () => { started = true; shownMoment = ''; thinkKey = ''; userSel = null; stage.classList.remove('idle'); kick(); });
  skip.addEventListener('click', () => { started = true; stage.classList.remove('idle'); waiting = null; gi = GATES.length; play = 1; kick(); });
  replayBtn.addEventListener('click', () => {
    Object.entries(PICKS).forEach(([id, k]) => { P[id].pick = k; });
    play = 0; gi = 0; waiting = null; userSel = null; shownMoment = ''; thinkKey = '';
    applyIdea('android');
    kick();
  });
  new IntersectionObserver(([en]) => { visible = en.intersectionRatio > 0.55; if (visible) kick(); }, { threshold: [0, 0.55, 1] }).observe(stage);
  addEventListener('resize', () => kick());

  // Without scroll to drive it, show the finished plan: reduced motion, or a window that cannot scroll.
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const isStatic = () => reduced.matches;
  let raf = 0;
  function update() {
    raf = 0;
    if (root.classList.contains('static')) render(1);
  }
  function decide() {
    root.classList.remove('static');
    root.classList.toggle('static', isStatic());
    update();
    if (!root.classList.contains('static')) kick();
  }
  addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(update); }, { passive: true });
  addEventListener('resize', decide);
  addEventListener('load', update);
  reduced.addEventListener('change', decide);
  decide();
})();
