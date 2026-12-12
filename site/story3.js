// One goal, told by scrolling.
// The section is tall; its stage sticks while you scroll. Scroll position becomes progress (0..1),
// and progress becomes a point in a list of events, replayed from the start each frame.
// The story: you write one goal. It plans the work as a dependency graph: small pieces, grouped into stages,
// each stage with what "done" means. Pieces run as soon as what they depend on is done, several at once.
// When only you can decide, everything stops and it asks you: that is its own moment. Midway you add more work;
// it finds the right place in the graph. The last stage has no end of its own: it keeps going until a number is reached.
function story3() {
  const U = window.AppUI;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // The opening: the goal is typed into a large box, Start is pressed, then the app rises into view.
  const TYPED = 0.045, HL = [0.048, 0.052, 0.056], PRESS = 0.061, TYPE_END = 0.076;
  // The goal in parts; the key phrases light up one by one as it reads them.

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
  // ---- The story is one data object: its goal, stages, pieces, done-when lines, ideas, events, learnings. The engine below is generic. ----
  const climb = (() => {
    const GOAL = 'Build the game I sketched at fourteen. Get it on the App Store, and keep going until 100 people play it.';
    const PARTS = [['Build the game I sketched', 1], [' at fourteen. Get it on the '], ['App Store', 2], [', and keep going until '], ['100 people play it', 3], ['.']];
    // Stages: one node each. checks: the lines of "done when", each met when its piece is done.
    // sk: shown as shape only, so the story nodes stand out. x, y: where the node sits, in percent.
    const STAGES = {
      style: { n: '01', name: 'The plan', x: 12.5, y: 50, checks: [['You pick the kind of game', 'y_pick'], ['Every level sketched out', 'y_all']] },
      build: { n: '02', name: 'Build the game', x: 31.25, y: 14, checks: [['The world and 8 levels are made', 'l_lay'], ['Controls and sound work', 'l_mix']] },
      playtest: { n: '03', name: 'Playtest', x: 50, y: 50, checks: [['200 test runs played', 't_run'], ['No level stops most testers', 't_hard'], ['Every level retested', 't_retest']] },
      store: { n: '04', name: 'Store page', x: 31.25, y: 86, checks: [['Icon and screenshots ready', 's_shots'], ['Trailer cut, page put together', 's_page']] },
      ship: { n: '05', name: 'App Store', x: 68.75, y: 14, checks: [['Signed build uploaded', 'h_sign'], ['Privacy and age forms filed', 'h_forms'], ['Apple approves it', 'h_review'], ['Live on the App Store', 'h_live']] },
      android: { n: '+', name: 'Google Play', added: true, x: 68.75, y: 86, checks: [['Controls work on touch', 'd_port'], ['Tested on 6 phones', 'd_test'], ['Live on Google Play', 'd_live']] },
      players: { n: '06', name: 'First 100 players', open: true, x: 87.5, y: 50, checks: [['100 people play it', 'p_until'], ['Reviews average 4 stars', 'p_until']] },
    };
    // Pieces: the dependency graph inside the stages. deps: what must be done first.
    // A piece with q stops for you (an idea if idea: true).
    const P = {
      y_draft: { s: 'style', t: 'Read your notebook page' },
      y_pick: { s: 'style', t: 'The kind of game', deps: ['y_draft'], q: 'What kind of game is it?', choices: ['A calm climbing game', 'A fast arcade game', 'A puzzle game'], pick: 0, sug: 0 },
      y_all: { s: 'style', t: 'Sketch every level', deps: ['y_pick'] },

      c_chars: { s: 'build', t: 'Design the characters', deps: ['y_all'] },
      c_world: { s: 'build', t: 'Build the world', deps: ['y_all'] },
      c_sound: { s: 'build', t: 'Music and sound', deps: ['y_pick'] },
      l_lay: { s: 'build', t: 'Lay out 8 levels', deps: ['c_chars', 'c_world'] },
      l_ctl: { s: 'build', t: 'Write the controls', deps: ['l_lay'] },
      l_mix: { s: 'build', t: 'Put in the sound', deps: ['l_lay', 'c_sound'] },

      t_run: { s: 'playtest', t: 'Test-play, 200 runs', deps: ['l_ctl', 'l_mix'] },
      t_hard: { s: 'playtest', t: 'Level 4', deps: ['t_run'], q: 'Most testers fail level 4. Make it easier, or keep it?', choices: ['Easier', 'Keep it'], pick: 0, sug: 0, why: ['taste_calm', 'soul_kid'] },
      t_night: { s: 'playtest', t: 'Secret night level', deps: ['t_run'], idea: true, q: 'Add a secret night level, for players who finish all eight?', choices: ['Yes', 'Not now'], pick: 0, sug: 0, why: ['soul_kid', 'hard'] },
      t_retest: { s: 'playtest', t: 'Retune and test again', deps: ['t_hard', 't_night'] },

      s_icon: { s: 'store', t: 'Draw the icon', deps: ['y_all'] },
      s_text: { s: 'store', t: 'Write the store text', deps: ['y_pick'] },
      s_shots: { s: 'store', t: 'Screenshots, 5 phone sizes', deps: ['y_all'] },
      s_trailer: { s: 'store', t: 'Cut the trailer', deps: ['s_shots'] },
      s_page: { s: 'store', t: 'Put the page together', deps: ['s_icon', 's_text', 's_shots', 's_trailer'] },

      h_sign: { s: 'ship', t: 'Sign the build', deps: ['t_retest'] },
      h_forms: { s: 'ship', t: 'Privacy and age forms', deps: ['s_page'] },
      h_review: { s: 'ship', t: 'Apple review', deps: ['h_sign', 'h_forms'], fail: true },
      h_age: { s: 'ship', t: 'Age rating', deps: ['h_review'], q: 'Apple rejected it over the age rating. What is your answer?', choices: ['9+, no ads', '4+', '12+'], pick: 0, sug: 0, why: ['soul_kid', 'taste_calm'] },
      h_resub: { s: 'ship', t: 'Fix and resubmit', deps: ['h_age'] },
      h_live: { s: 'ship', t: 'Released', deps: ['h_resub'] },

      d_port: { s: 'android', t: 'Port the controls', deps: ['t_retest'] },
      d_test: { s: 'android', t: 'Test on 6 phones', deps: ['d_port'] },
      d_page: { s: 'android', t: 'Google Play page', deps: ['s_page'] },
      d_live: { s: 'android', t: 'Released on Google Play', deps: ['d_test', 'd_page'] },

      p_count: { s: 'players', t: 'Count people playing', deps: ['h_live', 'd_live'] },
      p_free: { s: 'players', t: 'Night level free', deps: ['p_count'], idea: true, q: 'Give the night level free to the first 100 players?', choices: ['Yes', 'Not now'], pick: 0, sug: 0, why: ['night', 'soul_kid'] },
      p_post: { s: 'players', t: 'Your trailer', deps: ['p_count'], q: 'Post the trailer from your own account?', choices: ['Post it', 'Not yet'], pick: 0, sug: 0, why: ['taste_store', 'soul_kid'] },
      p_until: { s: 'players', t: 'Until 100 people play', deps: ['p_free', 'p_post'], loop: 'p_count' },
    };
    // New work you can add midway. Whichever you pick becomes the added stage.
    const IDEAS = {
      android: { text: 'Also put it on Android.', name: 'Google Play', checks: ['Controls work on touch', 'Tested on 6 phones', 'Live on Google Play'], t: ['Port the controls', 'Test on 6 phones', 'Google Play page', 'Released on Google Play'] },
      lang: { text: 'Translate it into Spanish and Japanese.', name: 'Two languages', checks: ['Every line translated', 'Checked by native speakers', 'Live in both languages'], t: ['Pull out every line', 'Translate both languages', 'Store pages in both', 'Released in both'] },
      editor: { text: 'Let players make their own levels.', name: 'Level editor', checks: ['Players can build a level', 'Levels can be shared', 'Live in an update'], t: ['Design the editor', 'Build the editor', 'Share levels', 'Released as an update'] },
    };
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
    ev(3, 'think', 'style', ['Reading your notebook page', 'Working out what kind of game it is', 'Only you can say which']);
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
    // ---- What it learns: every answer and every finished piece of work leaves a learning, in one of four levels. ----
    const GROUPS = [
      ['soul', 'Soul', 'Who you are and what you are building for'],
      ['taste', 'Taste', 'How you like things'],
      ['workflow', 'Workflow', 'How the work should run'],
      ['repo', 'Repository', 'Facts about this codebase'],
    ];
    const pk = (id) => P[id].pick;
    // g: group, tag: its kind, src: where it came from, from: the card that produced it ('q' = the question just answered).
    const LEARN = [
      { id: 'taste_calm', from: 'q', g: () => 'taste', tag: 'Feel', t: () => ['Calm over fast', 'Fast and punchy', 'Puzzles over action'][pk('y_pick')], src: () => 'From your answer', on: (st) => st.done.y_pick },
      { id: 'soul_kid', from: 'style', g: () => 'soul', tag: 'Purpose', t: () => 'Built for the kid who sketched it', src: () => 'From The plan · your notebook page', on: (st) => st.done.y_all },
      { id: 'repo_levels', from: 'build', g: () => 'repo', tag: 'Structure', t: () => 'Levels load from one file', src: () => 'From Build the game · 8 levels', on: (st) => st.done.l_lay },
      { id: 'taste_store', from: 'store', g: () => 'taste', tag: 'Look', t: () => 'Quiet, hand-drawn store page', src: () => 'From Store page · the page', on: (st) => st.done.s_page },
      { id: 'wf_runs', from: 'playtest', g: () => 'workflow', tag: 'Testing', t: () => 'Test 200 runs before shipping', src: () => 'From Playtest · 200 runs', on: (st) => st.done.t_run },
      { id: 'hard', from: 'q', g: () => (pk('t_hard') ? 'soul' : 'taste'), tag: 'Principle', t: () => (pk('t_hard') ? 'The game should feel earned' : 'Forgiving early levels'), src: () => 'From your answer', on: (st) => st.done.t_hard },
      { id: 'night', from: 'q', g: () => (pk('t_night') ? 'workflow' : 'soul'), tag: 'Audience', t: () => (pk('t_night') ? 'Ask before adding extras' : 'Reward players who finish'), src: () => 'From your answer', on: (st) => st.done.t_night },
      { id: 'repo_sign', from: 'ship', g: () => 'repo', tag: 'Build', t: () => 'Release builds are signed once', src: () => 'From App Store · signing', on: (st) => st.done.h_sign },
      { id: 'wf_age', from: 'q', g: () => 'workflow', tag: 'Release', t: () => 'Check age rules before submitting', src: () => "From Apple's rejection", on: (st) => st.done.h_age },
      { id: 'repo_touch', from: 'android', g: () => 'repo', tag: 'Convention', t: () => 'Touch controls share the level code', src: () => 'From Google Play · controls', on: (st) => st.done.d_port },
      { id: 'free', from: 'q', g: () => (pk('p_free') ? 'workflow' : 'soul'), tag: 'Audience', t: () => (pk('p_free') ? 'Keep launches simple' : 'Generous to the first players'), src: () => 'From your answer', on: (st) => st.done.p_free },
      { id: 'post', from: 'q', g: () => (pk('p_post') ? 'workflow' : 'taste'), tag: 'Tone', t: () => (pk('p_post') ? 'Show me the trailer before posting' : 'Trailer in my own voice'), src: () => 'From your answer', on: (st) => st.done.p_post },
    ];
    const LBY = Object.fromEntries(LEARN.map((l) => [l.id, l]));
    // When a later stage starts, it reads one of these.
    const USES = { playtest: 'taste_calm', android: 'repo_levels', players: 'soul_kid' };
    return { GOAL, PARTS, STAGES, P, IDEAS, OUTS, TICKETS, E, TOTAL, HOURS, evHours, GROUPS, LEARN, USES };
  })();
  // ---- Stories. Each is one data object; the engine below is generic. ----
  const GROUPS_FOR = (m4) => [['soul', 'Soul', 'Who you are and what you are building for'], ['taste', 'Taste', 'How you like things'], ['workflow', 'Workflow', 'How the work should run'], ['repo', 'Repository', m4]];
  const HOURS_OF = (d) => ([t, id]) => (t === 'tick' ? d.HOURS[id] || 6 : t === 'fail' ? 36 : t === 'grow' ? 18 : t === 'count' ? 30 : t === 'think' ? 0.5 : t === 'plan' ? 0.2 : 0);
  function defStory(d) {
    const E = [];
    d.script((w, ...e) => E.push({ w, e }));
    d.E = E; d.TOTAL = E.reduce((s, x) => s + x.w, 0);
    d.evHours = HOURS_OF(d);
    d.GROUPS = GROUPS_FOR(d.meaning4);
    const pk = (id) => d.P[id].pick;
    d.LEARN = d.learn(pk);
    d.picks = Object.fromEntries(Object.entries(d.P).filter(([, p]) => p.q).map(([id, p]) => [id, p.pick]));
    return d;
  }
  Object.assign(climb, { key: 'climb', pitch: 'Ship the game I sketched at fourteen.', doneText: 'Done: live, and 100 people playing', tag: 'Software', name: 'Build a game', wtitle: 'The Climb', add: 'android', end: 'p_until', addAfter: '03 Playtest · 04 Store page', meaning4: 'Facts about this codebase',
    pos: { style: [0, 1], build: [1, 1], playtest: [2, 1], ship: [3, 1], players: [4, 1], store: [1, 2], android: [3, 2] } });
  climb.GROUPS = GROUPS_FOR(climb.meaning4);
  climb.picks = Object.fromEntries(Object.entries(climb.P).filter(([, p]) => p.q).map(([id, p]) => [id, p.pick]));

  const app = defStory({
    key: 'app', pitch: 'Turn my invoicing sheet into a paid app.', doneText: 'Done: 20 freelancers paying', tag: 'Product', name: 'Launch a paid app', wtitle: 'Tally', add: null, end: 'c_until', meaning4: 'Facts about this codebase',
    GOAL: 'Turn my invoicing spreadsheet into an app freelancers pay for. Keep going until 20 of them are paying.',
    PARTS: [['Turn my invoicing spreadsheet', 1], [' into an app '], ['freelancers pay for', 2], ['. Keep going until '], ['20 of them are paying', 3], ['.']],
    pos: { app: [0, 1], billing: [1, 1], landing: [1, 2], emails: [2, 1], docs: [2, 2], customers: [3, 1] },
    STAGES: {
      app: { n: '01', name: 'The app', checks: [['Invoices match the sheet', 'a_match'], ['Sends a PDF by email', 'a_pdf']] },
      billing: { n: '02', name: 'Billing', checks: [['Card payments work', 'b_card'], ['Refunds work', 'b_refund']] },
      landing: { n: '03', name: 'Landing page', checks: [['Says what it does in a line', 'l_ask'], ['Loads in a second', 'l_fast']] },
      emails: { n: '04', name: 'Sign-up emails', checks: [['Welcome email sent', 'e_welcome'], ['Day-3 nudge sent', 'e_nudge']] },
      docs: { n: '05', name: 'Help docs', checks: [['Ten answers written', 'd_write']] },
      customers: { n: '06', name: 'First 20 customers', open: true, checks: [['20 freelancers paying', 'c_until'], ['Churn under 5%', 'c_until']] },
    },
    P: {
      a_read: { s: 'app', t: 'Read the spreadsheet' },
      a_match: { s: 'app', t: 'Rebuild its formulas as code', deps: ['a_read'] },
      a_pdf: { s: 'app', t: 'Make the invoice PDF and email it', deps: ['a_match'] },
      b_look: { s: 'billing', t: 'See what similar tools charge' },
      b_price: { s: 'billing', t: 'The price', deps: ['b_look'], q: 'Monthly price or one-off?', choices: ['Monthly, $9', 'One-off, $49', 'Both'], pick: 0, sug: 0, why: [] },
      b_card: { s: 'billing', t: 'Take card payments', deps: ['a_match', 'b_price'] },
      b_flag: { s: 'billing', t: 'The provider flags the checkout', deps: ['b_card'], fail: true },
      b_policy: { s: 'billing', t: 'Write the refund policy page', deps: ['b_flag'] },
      b_refund: { s: 'billing', t: 'Resubmit; refunds approved', deps: ['b_policy'] },
      l_copy: { s: 'landing', t: 'Write the page', deps: ['a_match'] },
      l_ask: { s: 'landing', t: 'Trial or demo', deps: ['l_copy'], q: 'Free trial or a live demo?', choices: ['Live demo, no sign-up', '14-day trial'], pick: 0, sug: 0, why: ['soul_acct', 'taste_plain'] },
      l_fast: { s: 'landing', t: 'Make it load in a second', deps: ['l_ask'] },
      e_welcome: { s: 'emails', t: 'Write the welcome email', deps: ['b_card'] },
      e_nudge: { s: 'emails', t: 'Write the day-3 nudge', deps: ['e_welcome'] },
      d_collect: { s: 'docs', t: 'Collect the likely questions', deps: ['l_copy'] },
      d_write: { s: 'docs', t: 'Write ten answers', deps: ['d_collect'] },
      c_who: { s: 'customers', t: 'Who first', deps: ['e_nudge', 'd_write'], q: 'Which freelancers first?', choices: ['Designers', 'Developers', 'Everyone'], pick: 0, sug: 0, why: ['repo_sheet'] },
      c_invite: { s: 'customers', t: 'Invite them', deps: ['c_who'] },
      c_until: { s: 'customers', t: 'Until 20 are paying', deps: ['c_invite'] },
    },
    OUTS: [['The app matches your sheet and sends invoices', 'a_pdf', 1], ['Freelancers can pay, and get refunds', 'b_refund', 2], ['20 of them are paying', 'c_until', 3]],
    HOURS: { a_read: 2, a_match: 20, a_pdf: 10, b_look: 3, b_card: 14, b_policy: 6, b_refund: 12, l_copy: 8, l_fast: 6, e_welcome: 5, e_nudge: 5, d_collect: 4, d_write: 12, c_invite: 10, c_until: 120 },
    USES: { landing: 'soul_acct', emails: 'wf_test', customers: 'taste_plain' },
    script(ev) {
      ev(0.6, 'outcomeOn');
      ev(3, 'think', 'outcome', ['Reading your goal', 'Writing what done means for all of it']);
      ev(1.5, 'out', 0); ev(1.5, 'out', 1); ev(1.5, 'out', 2);
      ev(3, 'think', 'outcome', ['Finding the stages that get there', 'Writing what done means for each']);
      ev(1.2, 'dock');
      ['app', 'billing', 'landing', 'emails', 'docs', 'customers'].forEach((s) => ev(0.9, 'plan', s));
      ev(1.8, 'select', 'billing');
      ev(1, 'tick', 'b_look');
      ev(3, 'think', 'billing', ['Comparing what similar tools charge', 'Most freelancers pay monthly', 'The price is your call']);
      ev(2.4, 'ask', 'b_price'); ev(2, 'answer', 'b_price'); ev(0.8, 'close');
      ev(1.8, 'select', 'app');
      ev(1, 'tick', 'a_read'); ev(0.8, 'tick', 'a_match'); ev(0.8, 'tick', 'a_pdf'); ev(0.6, 'tick', 'l_copy'); ev(0.6, 'tick', 'd_collect');
      ev(1.8, 'select', 'billing');
      ev(0.8, 'tick', 'b_card');
      ev(1.4, 'fail', 'b_flag');
      ev(3, 'think', 'billing', ['Reading why the checkout was flagged', 'There is no refund policy page', 'It writes one and resubmits']);
      ev(0.8, 'tick', 'b_policy'); ev(0.6, 'tick', 'b_flag'); ev(0.8, 'tick', 'b_refund');
      ev(1.8, 'select', 'landing');
      ev(3, 'think', 'landing', ['Reading how people try tools like this', 'A demo skips the sign-up wall', 'Trial or demo is your call']);
      ev(2.4, 'ask', 'l_ask'); ev(2, 'answer', 'l_ask'); ev(0.8, 'close');
      ev(0.8, 'tick', 'l_fast');
      ev(1.8, 'select', 'emails');
      ev(0.8, 'tick', 'e_welcome'); ev(0.8, 'tick', 'e_nudge'); ev(0.8, 'tick', 'd_write');
      ev(1.8, 'select', 'customers');
      ev(3, 'think', 'customers', ['Looking at who your sheet was built for', 'Designers asked for it first', 'Who to start with is your call']);
      ev(2.4, 'ask', 'c_who'); ev(2, 'answer', 'c_who'); ev(0.8, 'close');
      ev(1, 'tick', 'c_invite'); ev(0.9, 'grow', null, 4, 2); ev(0.9, 'grow', null, 9, 4); ev(0.9, 'grow', null, 15, 6);
      ev(1.2, 'count', null, 20, 6);
      ev(1.2, 'tick', 'c_until'); ev(3, 'end');
    },
    learn: (pk) => [
      { id: 'soul_acct', from: 'app', g: () => 'soul', tag: 'Audience', t: () => 'For people who hate accounting', src: () => 'From The app · your spreadsheet', on: (st) => st.done.a_read },
      { id: 'repo_sheet', from: 'app', g: () => 'repo', tag: 'Origin', t: () => "Built from a designer's sheet", src: () => 'From The app · your spreadsheet', on: (st) => st.done.a_read },
      { id: 'wf_price', from: 'q', g: () => 'workflow', tag: 'Review', t: () => 'Show me pricing before it ships', src: () => 'From your answer', on: (st) => st.done.b_price },
      { id: 'taste_screen', from: 'app', g: () => 'taste', tag: 'Feel', t: () => 'One screen per job', src: () => 'From The app · the formulas', on: (st) => st.done.a_match },
      { id: 'repo_table', from: 'app', g: () => 'repo', tag: 'Structure', t: () => 'Invoices live in one table', src: () => 'From The app · the formulas', on: (st) => st.done.a_match },
      { id: 'soul_min', from: 'app', g: () => 'soul', tag: 'Principle', t: () => 'An invoice in under a minute', src: () => 'From The app · the PDF', on: (st) => st.done.a_pdf },
      { id: 'taste_plain', from: 'landing', g: () => 'taste', tag: 'Tone', t: () => 'Plain words, no dashboards', src: () => 'From Landing page · the copy', on: (st) => st.done.l_copy },
      { id: 'wf_test', from: 'billing', g: () => 'workflow', tag: 'Testing', t: () => 'Test payments with real cards', src: () => 'From Billing · card payments', on: (st) => st.done.b_card },
      { id: 'repo_mail', from: 'emails', g: () => 'repo', tag: 'Convention', t: () => 'Emails go through one sender', src: () => 'From Sign-up emails · welcome', on: (st) => st.done.e_welcome },
    ],
  });

  const growth = defStory({
    key: 'growth', pitch: 'Ten sales calls a month, no cold emails by me.', doneText: 'Done: ten calls a month, twice over', tag: 'Business', name: 'Win customers', wtitle: 'Northwind', add: null, end: 'k_until', meaning4: 'Facts about this project',
    GOAL: 'Get my design studio ten sales calls a month, without me writing a single cold email.',
    PARTS: [['Get my design studio', 1], [' '], ['ten sales calls a month', 3], [', '], ['without me writing a single cold email', 2], ['.']],
    pos: { reach: [0, 1], offer: [0, 2], outreach: [1, 1], replies: [2, 1], numbers: [2, 2], calls: [3, 1] },
    STAGES: {
      reach: { n: '01', name: 'Who to reach', checks: [['200 companies that fit', 'r_list'], ['A named person at each', 'r_people']] },
      offer: { n: '02', name: 'The offer', checks: [['One page, one promise', 'f_page'], ['Three case studies written', 'f_cases']] },
      outreach: { n: '03', name: 'Outreach', checks: [['Emails sound like me', 'o_draft'], ['Sent from a warm inbox', 'o_pass']] },
      replies: { n: '04', name: 'Replies', checks: [['Every reply answered in a day', 'p_disc'], ['Calls land on my calendar', 'p_cal']] },
      numbers: { n: '05', name: 'The numbers', checks: [['Open and reply rates tracked', 'n_fix']] },
      calls: { n: '06', name: 'Ten calls a month', open: true, checks: [['10 calls booked', 'k_book'], ['2 months in a row', 'k_until']] },
    },
    P: {
      r_find: { s: 'reach', t: 'Find companies that fit' },
      r_who: { s: 'reach', t: 'Who first', deps: ['r_find'], q: 'Who do we go after first?', choices: ['Funded startups, 10-50 people', 'Agencies', 'Anyone hiring designers'], pick: 0, sug: 0, why: [] },
      r_list: { s: 'reach', t: 'Build the list of 200', deps: ['r_who'] },
      r_people: { s: 'reach', t: 'Find a named person at each', deps: ['r_list'] },
      f_page: { s: 'offer', t: 'Write the one-page offer' },
      f_cases: { s: 'offer', t: 'Write three case studies', deps: ['f_page'] },
      o_draft: { s: 'outreach', t: 'Draft emails in your voice', deps: ['f_page', 'r_people'] },
      o_send: { s: 'outreach', t: 'Send the first batch', deps: ['o_draft'] },
      o_spam: { s: 'outreach', t: 'The emails land in spam', deps: ['o_send'], fail: true },
      o_domain: { s: 'outreach', t: 'Set up the sending domain properly', deps: ['o_spam'] },
      o_warm: { s: 'outreach', t: 'Warm the inbox for a week', deps: ['o_domain'] },
      o_pass: { s: 'outreach', t: 'Deliverability passes', deps: ['o_warm'] },
      p_answer: { s: 'replies', t: 'Answer each reply within a day', deps: ['o_pass'] },
      p_disc: { s: 'replies', t: 'A discount ask', deps: ['p_answer'], q: 'A reply asks for a discount. Offer one?', choices: ['No, offer a smaller first project', '10% off', 'Ask me each time'], pick: 0, sug: 0, why: ['taste_price', 'taste_short'] },
      p_cal: { s: 'replies', t: 'Put calls on your calendar', deps: ['p_disc'] },
      n_track: { s: 'numbers', t: 'Track opens and replies', deps: ['o_send'] },
      n_rate: { s: 'numbers', t: 'The reply rate', deps: ['n_track'], q: 'Reply rate is 2%. Change the emails or the list?', choices: ['The list: it is too broad', 'The emails'], pick: 0, sug: 0, why: ['soul_fewer'] },
      n_fix: { s: 'numbers', t: 'Apply the change', deps: ['n_rate'] },
      k_book: { s: 'calls', t: 'Book the calls', deps: ['p_cal', 'n_fix'] },
      k_until: { s: 'calls', t: 'Until ten calls a month, twice', deps: ['k_book'] },
    },
    OUTS: [['200 companies that fit, each with a name', 'r_people', 1], ['Emails go out without you', 'o_pass', 2], ['Ten calls a month, two months running', 'k_until', 3]],
    HOURS: { r_find: 8, r_list: 12, r_people: 16, f_page: 6, f_cases: 14, o_draft: 6, o_send: 4, o_domain: 4, o_warm: 168, o_pass: 6, p_answer: 12, p_cal: 8, n_track: 6, n_fix: 10, k_book: 240, k_until: 240 },
    USES: { outreach: 'taste_short', replies: 'soul_enjoy', numbers: 'repo_leads', calls: 'soul_spam' },
    script(ev) {
      ev(0.6, 'outcomeOn');
      ev(3, 'think', 'outcome', ['Reading your goal', 'Writing what done means for all of it']);
      ev(1.5, 'out', 0); ev(1.5, 'out', 1); ev(1.5, 'out', 2);
      ev(3, 'think', 'outcome', ['Finding the stages that get there', 'Writing what done means for each']);
      ev(1.2, 'dock');
      ['reach', 'offer', 'outreach', 'replies', 'numbers', 'calls'].forEach((s) => ev(0.9, 'plan', s));
      ev(1.8, 'select', 'reach');
      ev(1, 'tick', 'r_find');
      ev(3, 'think', 'reach', ['Looking at who has hired studios like yours', 'Funded startups buy fastest', 'Who to chase first is your call']);
      ev(2.4, 'ask', 'r_who'); ev(2, 'answer', 'r_who'); ev(0.8, 'close');
      ev(0.8, 'tick', 'r_list'); ev(0.8, 'tick', 'r_people');
      ev(1.8, 'select', 'offer');
      ev(0.8, 'tick', 'f_page'); ev(0.8, 'tick', 'f_cases');
      ev(1.8, 'select', 'outreach');
      ev(0.8, 'tick', 'o_draft'); ev(0.8, 'tick', 'o_send'); ev(0.6, 'tick', 'n_track');
      ev(1.4, 'fail', 'o_spam');
      ev(3, 'think', 'outreach', ['Reading why the emails hit spam', 'The sending domain is brand new', 'It sets it up properly and warms it']);
      ev(0.8, 'tick', 'o_domain'); ev(0.9, 'grow', null, 0, 1); ev(0.8, 'tick', 'o_warm'); ev(0.8, 'tick', 'o_pass'); ev(0.6, 'tick', 'o_spam');
      ev(1.8, 'select', 'replies');
      ev(0.8, 'tick', 'p_answer');
      ev(3, 'think', 'replies', ['A reply asks for a discount', 'Discounts teach buyers to wait', 'Whether to offer one is your call']);
      ev(2.4, 'ask', 'p_disc'); ev(2, 'answer', 'p_disc'); ev(0.8, 'close');
      ev(0.8, 'tick', 'p_cal');
      ev(1.8, 'select', 'numbers');
      ev(3, 'think', 'numbers', ['Reply rate is 2%', 'The list is wide, the emails are fine', 'What to change is your call']);
      ev(2.4, 'ask', 'n_rate'); ev(2, 'answer', 'n_rate'); ev(0.8, 'close');
      ev(0.8, 'tick', 'n_fix');
      ev(1.8, 'select', 'calls');
      ev(1, 'tick', 'k_book'); ev(0.9, 'grow', null, 4, 2); ev(0.9, 'grow', null, 8, 4);
      ev(1.2, 'count', null, 10, 6);
      ev(1.2, 'tick', 'k_until'); ev(3, 'end');
    },
    learn: (pk) => [
      { id: 'soul_fewer', from: 'q', g: () => 'soul', tag: 'Audience', t: () => (pk('r_who') === 0 ? 'Fewer, better-fit companies' : 'Anyone who might buy'), src: () => 'From your answer', on: (st) => st.done.r_who },
      { id: 'soul_enjoy', from: 'reach', g: () => 'soul', tag: 'Audience', t: () => 'Only clients we would enjoy', src: () => 'From Who to reach · the list', on: (st) => st.done.r_list },
      { id: 'repo_leads', from: 'reach', g: () => 'repo', tag: 'Structure', t: () => 'Leads live in one sheet', src: () => 'From Who to reach · named people', on: (st) => st.done.r_people },
      { id: 'taste_short', from: 'offer', g: () => 'taste', tag: 'Tone', t: () => 'Short, plain emails', src: () => 'From The offer · the one page', on: (st) => st.done.f_page },
      { id: 'taste_price', from: 'offer', g: () => 'taste', tag: 'Stance', t: () => 'Never compete on price', src: () => 'From The offer · case studies', on: (st) => st.done.f_cases },
      { id: 'wf_ten', from: 'outreach', g: () => 'workflow', tag: 'Review', t: () => 'Show me the first ten emails', src: () => 'From Outreach · the drafts', on: (st) => st.done.o_draft },
      { id: 'repo_dom', from: 'outreach', g: () => 'repo', tag: 'Convention', t: () => 'One sender per domain', src: () => 'From the spam setback', on: (st) => st.done.o_domain },
      { id: 'soul_spam', from: 'outreach', g: () => 'soul', tag: 'Principle', t: () => 'Never spam anyone', src: () => 'From the spam setback', on: (st) => st.done.o_pass },
      { id: 'wf_stop', from: 'replies', g: () => 'workflow', tag: 'Release', t: () => 'Stop a sequence on any reply', src: () => 'From Replies · the first reply', on: (st) => st.done.p_answer },
    ],
  });

  const STORIES = { climb, app, growth };
  const EXT = { climb: 'game', app: 'app', growth: 'growth' };
  Object.entries(STORIES).forEach(([k, v]) => { v.ikey = k; v.id = EXT[k]; });
  // The story in play. Everything below reads these, and loadStory() swaps them.
  let S = climb, GOAL, PARTS, STAGES, P, IDEAS, OUTS, E, TOTAL, evHours, GROUPS, LEARN, USES, LBY, SIDS;
  function bind(k) {
    S = STORIES[k];
    ({ GOAL, PARTS, STAGES, P, IDEAS, OUTS, E, TOTAL, evHours, GROUPS, LEARN, USES } = S);
    LBY = Object.fromEntries(LEARN.map((l) => [l.id, l]));
    SIDS = {};
    Object.entries(P).forEach(([id, d]) => { (SIDS[d.s] = SIDS[d.s] || []).push(id); });
  }
  bind('climb');
  let idea = 'android';
  function applyIdea(k) {
    idea = k;
    const v = IDEAS[k];
    climb.STAGES.android.name = v.name;
    climb.STAGES.android.checks.forEach((c, i) => { c[0] = v.checks[i]; });
    ['d_port', 'd_test', 'd_page', 'd_live'].forEach((id, i) => { climb.P[id].t = v.t[i]; });
    if (typeof nodes !== 'undefined' && nodes.android) nodes.android.n.dataset.idea = k;
  }


  const story = document.querySelector('.story');
  const stage = story.querySelector('.stage');

  // Top: the goal you wrote.
  const top = el('div', 'top');
  const goal = el('p', 'goal');
  const goalText = el('span'), caret = el('span', 'caret');
  goal.append(goalText, caret);
  top.append(el('span', 'who', 'Your goal'), goal);
  goal.replaceChildren(goalText);
  // The composer: where you write the goal, large, before anything else is on screen.
  const comp = el('div', 'composer');
  const cText = el('span', 'ctext');
  let cSpans = [];
  const cField = el('p', 'cfield');
  cField.append(cText, caret);
  const cBar = el('div', 'cbar');
  const start = el('button', 'cstart', 'Start  ⏎'); start.type = 'button';
  const hint = el('span', 'chint');
  cBar.append(hint, start);
  hint.textContent = 'Write the outcome, not the steps.';
  comp.append(el('span', 'clbl', 'New goal'), cField, cBar);

  // ---- The window: the app's own canvas, toolbar, cards and question boxes (appui kit, lifted from the web app). ----
  const win = el('div', 'win');
  const bar = el('div', 'titlebar');
  const lights = el('span', 'lights');
  lights.append(el('i'), el('i'), el('i'));
  const wtitle = el('span', 'wtitle', 'Outcome Factory');
  bar.append(lights, wtitle);
  const cv = U.canvas({ width: '100%', height: '100%' });
  const canvas = cv.box;
  const tb = cv.toolbar({ title: 'The Climb', bits: [], needs: 0 });
  cv.minimap(true);
  const body = el('div', 'wbody');
  const insp = el('aside', 'inspector');
  body.append(cv.el, insp);
  // Demo controls, in the app's own floating bar style.
  const ctl = el('div', 'appui dctl');
  const ctlBar = el('div', 'gfloat dbar');
  const addBtn = el('button', 'tbtn add', '+ Add work');
  const skip = el('button', 'tbtn skip', 'Skip to the end');
  const replayBtn = el('button', 'tbtn replay', 'Play it again');
  ctlBar.append(addBtn, skip, replayBtn);
  ctl.append(ctlBar);
  canvas.append(ctl);
  const cursor = el('div', 'cursor');
  cursor.innerHTML = '<i class="ring"></i><svg width="18" height="22" viewBox="0 0 18 22"><path d="M1.5 1.5 L1.5 17 L5.6 13.2 L8.4 19.8 L11 18.7 L8.3 12.2 L14 12.2 Z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  const ring = cursor.querySelector('.ring');
  win.append(bar, body, cursor);
  // Kept off screen: the old side panel's parts, so the scripted selection still has somewhere to write.
  const nowList = el('ul'), selBox = el('div'), itN = el('b'), youN = el('b'), daysN = el('b');

  // One node per stage: the app's outcome card, in a plain left-to-right layering by what waits on what.
  const NW = 272, GAP = 56, COL = NW + GAP, X0 = 24, ROW1 = 92, ROW2 = 340;
  let nodes = {}, wires = [], WORLD_W = 0, WORLD_H = 0, POS = {};
  function buildGraph() {
    wires.forEach((w) => w.p.remove());
    Object.values(nodes).forEach((x) => { const i = cv.nodes.indexOf(x.u); if (i >= 0) cv.nodes.splice(i, 1); x.u.el.remove(); });
    nodes = {}; wires = []; POS = S.pos;
    let nodeNo = 60;
    Object.entries(STAGES).forEach(([id, d]) => {
      const ids = Object.keys(P).filter((pid) => P[pid].s === id);
      const checks = d.checks;
      const grp = ids.map((pid, i) => { const g = checks.findIndex(([, cp]) => ids.indexOf(cp) >= i); return g < 0 ? checks.length - 1 : g; });
      const u = U.outcomeNode({ id: `OF-${++nodeNo}`, title: d.name, width: NW, open: true, lines: checks.map(([text]) => ({ text })) });
      const [c, r] = POS[id];
      d.px = X0 + c * COL; d.py = r === 1 ? ROW1 : ROW2;
      cv.add(u, d.px, d.py);
      nodes[id] = { d, n: u.el, u, ids, checks, grp, sig: [], stg: '', run: null, bk: '', bt: '', ttl: d.name, pill: 0, no: nodeNo };
    });
    const cols = Math.max(...Object.values(POS).map((p) => p[0])) + 1, rows = Math.max(...Object.values(POS).map((p) => p[1]));
    WORLD_W = X0 + cols * COL; WORLD_H = (rows > 1 ? ROW2 : ROW1) + 220;
    // Wires: one per stage that waits on another, drawn by the app's own wire.
    const pairs = new Set();
    Object.values(P).forEach((d) => (d.deps || []).forEach((dep) => { if (P[dep].s !== d.s) pairs.add(`${P[dep].s}>${d.s}`); }));
    // Idle: the same layout as grey blocks, so nothing of a finished run shows before you pick.
    cv.world.querySelectorAll('.skn, .sksvg').forEach((n) => n.remove());
    const hOf = (id) => 46 + STAGES[id].checks.length * 30;
    const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    sv.setAttribute('class', 'sksvg'); sv.setAttribute('width', WORLD_W); sv.setAttribute('height', WORLD_H);
    [...pairs].forEach((k) => {
      const [a, b] = k.split('>'), x1 = STAGES[a].px + NW, y1 = STAGES[a].py + hOf(a) / 2, x2 = STAGES[b].px, y2 = STAGES[b].py + hOf(b) / 2;
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', `M${x1},${y1} C${x1 + 30},${y1} ${x2 - 30},${y2} ${x2},${y2}`);
      sv.append(p);
    });
    cv.world.append(sv);
    Object.entries(STAGES).forEach(([id, d]) => {
      const n = el('div', 'skn');
      n.style.cssText = `left:${d.px}px;top:${d.py}px;width:${NW}px;height:${hOf(id)}px`;
      n.append(el('i', 'skh'));
      d.checks.forEach((c, i) => { const l = el('i', 'skl'); l.style.width = `${[78, 62, 70, 54][i % 4]}%`; n.append(l); });
      cv.world.append(n);
    });
    wires = [...pairs].map((k) => { const [a, b] = k.split('>'); const w = cv.wire(nodes[a].u, nodes[b].u, { kind: 'plain' }); w.el.classList.add('dw'); return { a, b, p: w }; });
  }

  // The add-work card (a small form: the app's new-work page, in a box).
  const qn = el('div', 'appui qadd-card');
  const qhead = el('div', 'nh'), qbody = el('div', 'qbody');
  qn.append(qhead, qbody);
  canvas.append(qn);
  function buildAdd() {
    qhead.replaceChildren(); qbody.replaceChildren();
    qn.dataset.kind = 'add';
    qhead.append(el('span', 'nname', 'New work'), el('span', 'qwhere', 'You add it, any time'));
    const field = el('div', 'field');
    field.append(el('span', 'typed', IDEAS[idea].text), el('span', 'caret'));
    const ideas = el('div', 'ideas');
    ideas.append(el('span', 'ilbl2', 'Ideas for this goal'));
    Object.entries(IDEAS).forEach(([k, v]) => { const b = el('button', `idea${k === idea ? ' pick' : ''}`, v.text); b.type = 'button'; b.dataset.k = k; ideas.append(b); });
    const r1 = el('div', 'prm placed');
    r1.append(el('span', 'k', 'Goes after'), el('span', 'v', '03 Playtest · 04 Store page'));
    const sub = el('div', 'qsubmit');
    { const qb = el('button', 'qadd', 'Add to the goal'); qb.type = 'button'; sub.append(qb); }
    qbody.append(field, ideas, r1, sub);
  }

  // A question: the app's real question card, beside the card that asks it, joined by its wire.
  let askQ = null; // { id, q, box, answered }
  function closeAsk() { if (askQ) { askQ.box.close(); askQ = null; } }
  function buildAsk(m) {
    const d = P[m.id], s = STAGES[d.s];
    const q = U.question({ kind: 'single', as: 'node', id: `OF-${nodes[d.s].no}`, title: d.q, suggestion: d.sug, choices: d.choices.map((label) => ({ label })) });
    const nh = el('div', 'nh');
    nh.append(el('span', 'nname', d.idea ? 'It has an idea' : 'It needs you'), el('span', 'qwhere', s.name));
    q.el.insertBefore(nh, q.el.firstChild);
    // The demo takes the picked option only: a note or a full page would go nowhere, so those two are left out.
    q.el.querySelectorAll('.qtools .lnk, .qft > .qsec').forEach((x) => x.remove());
    // Where the suggestion comes from: the learnings that informed it.
    const sug = [...q.el.querySelectorAll('.qopts .opw')].find((w) => w.querySelector('.rec'));
    const why = el('div', 'why');
    const known = (d.why || []).map((id) => LBY[id]).filter((l) => l && landed.has(l.id));
    if (!known.length) why.append(el('span', 'wl', 'No learnings yet. This one teaches it.'));
    else {
      why.append(el('span', 'wl', 'Suggested because'));
      known.forEach((l) => { const c = el('span', 'wc'); c.dataset.id = l.id; c.append(el('i'), document.createTextNode(l.t())); why.append(c); });
    }
    const host = sug && sug.querySelector('.ot');
    if (host) host.append(why); else q.el.querySelector('.qopts').after(why);
    const box = cv.askNode(nodes[d.s].u, q, { dx: 70 });
    askQ = { id: m.id, q, box, answered: false, why: known.map((l) => l.id) };
    if (known.length) setTimeout(() => { if (askQ && askQ.id === m.id) linkWhy(why, askQ.why); }, 750);
  }

  // The Learnings panel: the app's learnings view, in a column. Four levels, each with its meaning, a count and its rows.
  insp.className = 'appui lpanel';
  const rail = el('div', 'lrn');
  insp.append(rail);
  const lhead = el('div', 'lh');
  lhead.append(el('b', null, 'Learnings'));
  const ltotal = el('span', null, '0');
  lhead.append(ltotal);
  rail.append(lhead);
  let lgroups = {};
  function buildLearn() {
    rail.querySelectorAll('.lgrp').forEach((g) => g.remove());
    lgroups = {};
    GROUPS.forEach(([k, name, mean]) => {
      const box = el('div', 'lgrp'); box.dataset.g = k;
      const h2 = el('h2'); const cnt = el('span', null, '0');
      h2.append(document.createTextNode(name + ' '), cnt);
      box.append(h2, el('p', 'lmean', mean));
      const rows = el('div', 'lrows');
      box.append(rows);
      rail.append(box);
      lgroups[k] = { box, cnt, rows };
    });
  }
  const landed = new Map(), emitted = new Set();
  let learnNow = [], using = '', usingBy = '', whyOn = [];
  const dayOf = (st) => 1 + Math.floor((21 + st.hour) / 24);
  function rowFor(l, fresh) {
    const a = el('div', 'lrow'); a.dataset.id = l.id;
    const main = el('div', 'tx'); main.append(el('span', 'lt', l.t()), el('span', 'tag', l.tag));
    a.append(main, el('span', 'n', `${l.src()} · Day ${landed.get(l.id)}`));
    a.append(el('span', 'usedby'));
    if (fresh) a.classList.add('fresh');
    return a;
  }
  let freshId = '';
  function paintLearn() {
    const per = {};
    GROUPS.forEach(([k]) => { per[k] = []; });
    learnNow.forEach((l) => { if (landed.has(l.id)) per[l.g()].push(l); });
    let total = 0;
    GROUPS.forEach(([k]) => {
      const g = lgroups[k];
      total += per[k].length;
      g.cnt.textContent = String(per[k].length);
      g.rows.replaceChildren(...per[k].slice(-4).reverse().map((l) => rowFor(l, l.id === freshId)));
      if (!per[k].length) g.rows.append(el('div', 'lnone', 'Nothing learned yet'));
    });
    ltotal.textContent = String(total);
    markRows();
  }
  function markRows() {
    rail.querySelectorAll('.lrow').forEach((r) => {
      const id = r.dataset.id;
      r.classList.toggle('using', id === using || whyOn.includes(id));
      const ub = r.querySelector('.usedby');
      ub.textContent = id === using && usingBy ? `Used by ${usingBy}` : '';
      ub.classList.toggle('on', id === using && !!usingBy);
    });
  }
  // A chip leaves the card that earned it, flies to its level, and lands as a row.
  function land(l, day) { landed.set(l.id, day); freshId = l.id; paintLearn(); setTimeout(() => { if (freshId === l.id) { freshId = ''; rail.querySelectorAll('.lrow.fresh').forEach((r) => r.classList.remove('fresh')); } }, 1600); }
  function fly(l, day) {
    const src = l.from === 'q' ? (askQ ? askQ.q.el : nodes[Object.keys(STAGES)[0]].n) : nodes[l.from].n;
    const wb = win.getBoundingClientRect(), k = wb.width / (win.offsetWidth || wb.width) || 1;
    const r = src.getBoundingClientRect(), tr = lgroups[l.g()].box.getBoundingClientRect();
    const h = el('div', 'appui lchip');
    const chip = el('span', 'pill');
    chip.append(el('i'), document.createTextNode(l.t()));
    h.append(chip);
    h.style.transform = `translate(${(r.left + r.width / 2 - wb.left) / k}px, ${(r.top + r.height / 2 - wb.top) / k}px)`;
    win.append(h);
    void h.offsetWidth;
    h.style.transform = `translate(${(tr.left - wb.left) / k + 16}px, ${(tr.top - wb.top) / k + 8}px)`;
    h.classList.add('go');
    setTimeout(() => { h.remove(); land(l, day); }, 850);
  }
  function updateLearn(st) {
    const now = LEARN.filter((l) => l.on(st));
    const sig = now.map((l) => l.id).join();
    if (sig === learnNow.map((l) => l.id).join()) return;
    learnNow = now;
    if (emitted.size > now.length) { emitted.clear(); landed.clear(); }
    const added = now.filter((l) => !emitted.has(l.id));
    added.forEach((l) => {
      emitted.add(l.id);
      const day = dayOf(st);
      if (added.length <= 2 && !reduced.matches && !frozen) fly(l, day); else landed.set(l.id, day);
    });
    paintLearn();
  }
  // The thin line from a question's reasons to the rows they came from.
  const links = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  links.setAttribute('class', 'dlink');
  win.append(links);
  function linkWhy(whyEl, ids) {
    whyOn = ids; markRows();
    const wb = win.getBoundingClientRect(), k = wb.width / (win.offsetWidth || wb.width) || 1;
    links.setAttribute('viewBox', `0 0 ${win.offsetWidth} ${win.offsetHeight}`);
    links.replaceChildren();
    ids.forEach((id) => {
      const chip = whyEl.querySelector(`.wc[data-id="${id}"]`), row = rail.querySelector(`.lrow[data-id="${id}"]`);
      if (!chip || !row) return;
      const a = chip.getBoundingClientRect(), b = row.getBoundingClientRect();
      const x1 = (a.right - wb.left) / k, y1 = (a.top + a.height / 2 - wb.top) / k, x2 = (b.left - wb.left) / k, y2 = (b.top + 12 - wb.top) / k, c = Math.max(40, (x2 - x1) / 2);
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`);
      links.append(p);
    });
    links.classList.add('on');
    setTimeout(() => { links.classList.remove('on'); whyOn = []; markRows(); }, 2600);
  }

  // ---- Confetti, when the whole outcome closes. ----
  let confettied = false;
  function confetti() {
    if (reduced.matches) return;
    const c = el('canvas', 'dconf');
    const W = win.offsetWidth, H = win.offsetHeight, d = Math.min(2, devicePixelRatio || 1);
    c.width = W * d; c.height = H * d; c.style.width = W + 'px'; c.style.height = H + 'px';
    win.append(c);
    const g = c.getContext('2d'), R = Math.random, COLORS = ['#8fd08e', '#9bb8e8', '#E0A458', '#f2efe9'], parts = [];
    const add = (x, y, a0, a1, n) => { for (let i = 0; i < n; i++) { const a = a0 + (a1 - a0) * R(), sp = 380 + R() * 620; parts.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, r: R() * 6.28, vr: (R() - .5) * 14, w: 6 + R() * 6, h: 3 + R() * 4, c: COLORS[(R() * 4) | 0], t: -R() * .35, life: 2.1 + R() * .7, dr: .6 + R() * .8 }); } };
    add(W / 2, H * .55, -Math.PI * .85, -Math.PI * .15, 90); add(10, 10, Math.PI * .05, Math.PI * .45, 70); add(W - 10, 10, Math.PI * .55, Math.PI * .95, 70);
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(.05, (now - last) / 1000); last = now;
      g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height); g.setTransform(d, 0, 0, d, 0, 0);
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i]; p.t += dt; if (p.t < 0) continue;
        p.vy += 900 * dt; p.vx *= Math.pow(.5, dt * p.dr); p.vy *= Math.pow(.62, dt * p.dr); p.x += p.vx * dt + Math.sin(p.t * 4 + p.r) * 14 * dt; p.y += p.vy * dt; p.r += p.vr * dt;
        if (p.t > p.life) { parts.splice(i, 1); continue; }
        g.globalAlpha = Math.min(1, (p.life - p.t) / .5);
        g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.scale(1, Math.abs(Math.cos(p.t * 5 + p.r))); g.fillStyle = p.c; g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); g.restore();
      }
      if (parts.length) requestAnimationFrame(step); else c.remove();
    };
    requestAnimationFrame(step);
  }

  // The outcome node: the whole goal's done-when, written before any stage.
  const onode = el('div', 'onode appui');
  let ou = null, osig = [];
  const oover = el('div', 'oover');
  oover.append(onode);
  win.append(oover);
  const outs = el('ul', 'outs');
  function buildOuts() {
    outs.replaceChildren();
    if (ou) ou.el.remove();
    ou = U.outcomeNode({ id: 'OF-60', title: GOAL.split('. ')[0].replace(/\.$/, ''), width: 420, open: true, lines: OUTS.map(([t]) => ({ text: t, tickets: ['o'] })) });
    ou.el.classList.add('oc-keep');
    ou.setSelected(true);
    onode.prepend(ou.el);
    osig = [];
    dItems = OUTS.map(([t, , k]) => { const li = el('li'); li.append(el('i'), el('span', `hl k${k} on`, t)); outs.append(li); return li; });
    outs.prepend(el('li', 'olbl', 'Done when'));
  }
  top.append(outs);
  // Thinking is a badge: the app's own review badge, with its looping icon, on the card it concerns. Its label steps through the thoughts.
  const floatBadge = (parent) => {
    const u = U.outcomeNode({ id: 'OF-0', title: '', width: 300, badge: 'review', badgeText: 'Thinking' });
    const h = el('div', 'appui fbh');
    h.append(u.el);
    parent.append(h);
    return { u, h };
  };
  const oBadge = floatBadge(onode);
  const gBadge = floatBadge(canvas);
  gBadge.h.classList.add('gb');
  const hhead = stage.querySelector('.hhead');
  const heads = el('div', 'heads');
  heads.append(hhead, top);
  stage.append(heads, win, comp);
  const tryBtn = hhead.querySelector('.try');
  let shownMoment = '', lastScripted = null, userSel = null, frozen = false;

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

  function clockText(hours) {
    // From 9 pm on day one, when you pressed Start.
    const minutes = 21 * 60 + hours * 60;
    const day = 1 + Math.floor(minutes / (24 * 60));
    const m = Math.floor(minutes % (24 * 60));
    const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0');
    return `Day ${day} · ${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'am' : 'pm'}`;
  }

  // Paint one stage as the app's card: one check per line, the stage state, and the badge it would wear.
  function paintNode(sid, x, st, m, running, o) {
    const u = x.u;
    const planned = !!st.plan[sid];
    const grpPieces = x.checks.map(() => []);
    x.ids.forEach((id, i) => grpPieces[x.grp[i]].push(id));
    x.checks.forEach(([, pid], i) => {
      const ps = grpPieces[i];
      const state = !planned ? 'o' : st.done[pid] ? 'd' : ps.some((id) => st.failed[id] && !st.done[id]) ? 'x' : ps.some((id) => m && m.id === id && !m.answered) ? 'y' : ps.some((id) => running.includes(id)) ? 'r' : 'o';
      const line = { text: STAGES[sid].checks[i][0], met: !!st.done[pid] && planned, tickets: [state] };
      const sig = line.text + '|' + line.met + '|' + state;
      if (x.sig[i] !== sig) { x.sig[i] = sig; u.setLine(i, line); }
    });
    if (x.ttl !== STAGES[sid].name) { x.ttl = STAGES[sid].name; u.setTitle(x.ttl); }
    const bk = o.thinkStep != null ? 'review' : o.failedHere ? 'failed' : null;
    if (bk !== x.bk) { x.bk = bk; x.bt = o.thinkStep; u.setBadge(bk, bk === 'review' ? o.thinkStep : null); }
    else if (bk === 'review' && o.thinkStep !== x.bt) { x.bt = o.thinkStep; u.setReviewStep(o.thinkStep); }
    const pill = o.waiting ? 1 : 0;
    if (pill !== x.pill) { x.pill = pill; u.setQuestionPill(pill); }
    const run = o.working && !o.waiting;
    if (run !== x.run) { x.run = run; u.setRunning(run); }
    const stg = o.all ? 'done' : o.waiting ? 'waiting' : o.failedHere ? 'failed' : o.working ? 'working' : 'open';
    if (stg !== x.stg) { x.stg = stg; u.setStage(stg); }
  }

  // The camera: the app's own pan and zoom. It fits the whole graph, then follows the work at a readable size.
  let camKey = '';
  function camera(st, m, focus) {
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!W || !H) return;
    let v;
    const fit = !focus || !st.docked || st.done[S.end];
    if (fit) {
      const k = Math.min(1, (W - 40) / WORLD_W, (H - 30) / WORLD_H);
      v = { k, x: (W - WORLD_W * k) / 2, y: Math.max(8, (H - WORLD_H * k) / 2 - 8) };
    } else {
      const d = STAGES[focus], asking = !!(m && m.kind === 'ask');
      const k = Math.min(0.9, (W - 50) / (asking ? NW + 70 + 330 : NW + 40));
      const cx = d.px + (asking ? (NW + 70 + 330) / 2 : NW / 2), cy = d.py + (asking ? 130 : 90);
      const maxX = WORLD_W + 420 - W / k;
      const wx = Math.max(-40 / k, Math.min(maxX, cx - W / 2 / k));
      v = { k, x: -wx * k, y: Math.min(10, H / 2 - cy * k) };
    }
    const key = [v.k, Math.round(v.x), Math.round(v.y)].join();
    if (key !== camKey) { camKey = key; cv.setView(v, 800); }
  }

  const root = document.documentElement;
  let tbSig = '', needsN = 0;
  function render(p) {
    let left = Math.round(GOAL.length * clamp(p / TYPED));
    cSpans.forEach(([s, t, k]) => {
      s.textContent = t.slice(0, Math.max(0, left));
      left -= t.length;
      if (k) s.classList.add('on');
    });
    caret.style.visibility = p < PRESS ? 'visible' : 'hidden';
    start.classList.toggle('ready', p >= TYPED);
    start.classList.toggle('press', p >= PRESS && p < PRESS + 0.006);
    stage.classList.toggle('intro', p < PRESS + 0.006);
    const q = clamp((p - TYPE_END) / (1 - TYPE_END));
    const st = replay(q * TOTAL);
    const m = st.moment;
    const started = Object.keys(st.done).length > 0 || !!m;
    const running = Object.keys(P).filter((id) => st.plan[P[id].s] && started && ready(st, id) && !P[id].q && !st.failed[id]);
    const cur = st.cur || {};
    const thinking = cur.t === 'think' ? st.think : null;
    if (thinking) { const n = thinking.steps.length; thinking.step = thinking.steps[Math.min(n - 1, Math.floor(cur.f * n * 1.1))]; }
    // A stage that is starting reads one learning: its row lights up and its badge says so for a moment.
    const useId = cur.t === 'select' && USES[cur.id] && landed.has(USES[cur.id]) ? USES[cur.id] : '';
    const usingText = useId ? `Using: ${LBY[useId].t()}` : null;
    if (useId !== using || (useId && usingBy !== STAGES[cur.id].name)) { using = useId; usingBy = useId ? STAGES[cur.id].name : ''; markRows(); }
    const live = {};
    Object.entries(nodes).forEach(([sid, x]) => {
      const doneN = x.ids.filter((id) => st.done[id]).length;
      const all = doneN === x.ids.length;
      const working = !all && (doneN > 0 || x.ids.some((id) => running.includes(id)));
      const waiting = m && m.id && P[m.id].s === sid && !m.answered;
      live[sid] = all ? 'done' : working ? 'working' : '';
      x.n.classList.toggle('oc-keep', !!st.plan[sid]);
      const failedHere = x.ids.some((id) => st.failed[id] && !st.done[id]);
      paintNode(sid, x, st, m, running, { all, working, waiting: !!waiting, failedHere, thinkStep: thinking && thinking.id === sid ? thinking.step : (usingText && cur.id === sid ? usingText : null) });
    });
    if (S.add) nodes[S.add].n.classList.toggle('ghost', !!(thinking && thinking.id === S.add && !st.plan[S.add]));
    wires.forEach((w) => {
      const shown = st.plan[w.a] && st.plan[w.b];
      w.p.el.style.opacity = shown ? '' : '0';
      w.p.el.classList.toggle('lit', !!(shown && live[w.a] === 'done' && live[w.b] === 'working'));
    });
    updateLearn(st);
    // Questions: the app's question card, one at a time. The add-work card is its own form.
    bar.classList.toggle('thinking', !!thinking);
    addBtn.classList.toggle('active', !!m && m.kind === 'add');
    if (m && m.kind === 'ask') {
      if (!askQ || askQ.id !== m.id) { closeAsk(); buildAsk(m); }
      if (m.answered && !askQ.answered) { askQ.answered = true; askQ.q.pick(P[m.id].pick); askQ.q.el.classList.add('answered'); }
    } else closeAsk();
    qn.classList.toggle('on', !!(m && m.kind === 'add'));
    if (m && m.kind === 'add') {
      if (shownMoment !== 'add') { buildAdd(); shownMoment = 'add'; }
      qn.classList.toggle('typed', !!m.typed);
    } else if (shownMoment === 'add') shownMoment = '';
    const focus = m ? (m.kind === 'add' ? S.add : P[m.id].s) : thinking && thinking.id && STAGES[thinking.id] ? thinking.id : st.sel;
    camera(st, m, focus);
    onode.classList.toggle('on', !!st.onode && !st.docked);
    onode.classList.toggle('thinking', !!thinking && thinking.id === 'outcome');
    OUTS.forEach(([t, pid], i) => {
      const met = !!st.done[pid], sg = t + met;
      if (osig[i] !== sg) { osig[i] = sg; ou.setLine(i, { text: t, met, tickets: [met ? 'd' : 'o'] }); }
    });
    ou.el.classList.add('sel', 'oc-keep');
    ou.el.querySelectorAll('.oc-row').forEach((r, i) => { r.style.visibility = i < st.outs ? '' : 'hidden'; });
    outs.classList.toggle('on', !!st.docked);
    dItems.forEach((li, i) => li.classList.toggle('ok', !!st.done[OUTS[i][1]]));
    const setFloat = (b, text) => {
      b.h.classList.toggle('on', text != null);
      if (text != null && b.text !== text) { if (b.text == null) b.u.setBadge('review', text); else b.u.setReviewStep(text); b.text = text; }
      if (text == null) b.text = null;
    };
    setFloat(oBadge, thinking && thinking.id === 'outcome' ? thinking.step : null);
    const ghost = !!S.add && thinking && thinking.id === S.add && !st.plan[S.add];
    if (ghost) {
      const cb = canvas.getBoundingClientRect(), r = nodes[S.add].n.getBoundingClientRect();
      gBadge.h.style.left = `${r.left - cb.left}px`; gBadge.h.style.top = `${r.top - cb.top}px`; gBadge.h.style.right = 'auto'; gBadge.h.style.width = `${r.width}px`;
    }
    setFloat(gBadge, ghost ? thinking.step : null);

    // The scripted selection.
    const scripted = cur.t === 'select' && cur.f < 0.55 ? st.prevSel : st.sel;
    if (scripted !== lastScripted) { lastScripted = scripted; userSel = null; }
    const sel = userSel || scripted;
    Object.entries(nodes).forEach(([sid, x]) => x.u.setSelected(sid === sel));
    // The toolbar summary, in the app's own words.
    const doing = st.done[S.end] ? S.doneText
      : thinking ? 'Thinking'
      : m && m.kind === 'add' ? 'You add work'
      : m ? (m.answered ? 'Carrying on' : 'Waiting on you')
      : running.length ? `${running.length} running`
      : p > TYPE_END ? 'Planning' : '';
    const needs = m && m.kind === 'ask' && !m.answered ? 1 : 0;
    const sig = doing + '|' + (p > TYPE_END ? clockText(st.hour) : '') + '|' + needs;
    if (sig !== tbSig) {
      tbSig = sig;
      tb.setBits([doing, p > TYPE_END ? clockText(st.hour) : ''].filter(Boolean));
      tb.setNeeds(needs);
    }
    bar.classList.toggle('live', !!st.done[S.end]);
    if (st.done[S.end] && !confettied && started && play >= 0.999 && !frozen) { confettied = true; confetti(); }
    if (!st.done[S.end] && play < 0.98) confettied = false;
  }

  // The cursor: computed from the scroll, so it always lands in the same place.
  const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
  const lerp = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
  let pressed = null;
  function moveCursor(st, p) {
    const wb = win.getBoundingClientRect(), cb = canvas.getBoundingClientRect();
    const mid = (e, dx = 0.5, dy = 0.5) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width * dx - wb.left, y: r.top + r.height * dy - wb.top }; };
    const rest = { x: cb.left - wb.left + cb.width * 0.5, y: cb.top - wb.top + cb.height * 0.93 };
    const at = (a) => {
      if (a === 'pick') { const e = askQ && askQ.q.el.querySelector('.qopts .op.pick, .qopts .op'); return e ? mid(e) : rest; }
      if (a === 'field') { const e = qn.querySelector('.field'); return e ? mid(e, 0.85, 0.6) : rest; }
      if (a === 'add') return mid(addBtn);
      if (a.startsWith('node:')) return mid(nodes[a.slice(5)].n.querySelector('.oc-hd'), 0.4);
      return rest;
    };
    const c = st.cur || { t: '', f: 0 };
    const from = at(st.from);
    let pos = from, click = -1, target = null;
    if (c.t === 'ask') pos = lerp(from, at('pick'), ease(clamp((c.f - 0.4) / 0.6)));
    else if (c.t === 'answer') { pos = at('pick'); click = c.f / 0.4; target = askQ && askQ.q.el.querySelector('.qopts .op.pick'); }
    else if (c.t === 'close') pos = lerp(from, rest, ease(c.f));
    else if (c.t === 'add') { pos = lerp(from, at('add'), ease(clamp(c.f / 0.45))); click = (c.f - 0.45) / 0.3; target = addBtn; }
    else if (c.t === 'typed') pos = lerp(at('add'), at('field'), ease(clamp(c.f / 0.3)));
    else if (c.t === 'select') { const to = at('node:' + c.id); pos = lerp(from, to, ease(clamp(c.f / 0.5))); click = (c.f - 0.55) / 0.35; target = nodes[c.id].n; }
    cursor.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    cursor.classList.toggle('on', p > TYPE_END + 0.01 && !st.done[S.end]);
    const k = click >= 0 && click < 1 ? click : -1;
    ring.style.opacity = k >= 0 ? String(1 - k) : '0';
    ring.style.transform = `translate(-50%, -50%) scale(${k >= 0 ? 0.3 + k * 1.4 : 0.3})`;
    const now = k >= 0 && k < 0.45 ? target : null;
    if (pressed !== now) { if (pressed) pressed.classList.remove('press'); if (now) now.classList.add('press'); pressed = now; }
  }

  // The guided run: it plays by itself and stops wherever only you can act.
  // Gates: Start, every answer, adding work, and sending it in. Nothing moves on until you click.
  let GATES = [], PICKS = {};
  function buildGates() {
    GATES = [{ p: PRESS, kind: 'start' }];
    let acc = 0;
    E.forEach(({ w, e }) => {
      const at = TYPE_END + (1 - TYPE_END) * (acc / TOTAL);
      if (e[0] === 'answer') GATES.push({ p: at, kind: 'answer', id: e[1] });
      if (e[0] === 'add') GATES.push({ p: at, kind: 'add' });
      if (e[0] === 'typed') GATES.push({ p: at, kind: 'idea' });
      if (e[0] === 'think' && S.add && e[1] === S.add) GATES.push({ p: at, kind: 'submit' });
      acc += w;
    });
    PICKS = S.picks;
  }
  let started = false, play = 0, gi = 0, waiting = null, visible = false, last = 0, rafId = 0, confetti_ = 0;

  const coach = el('div', 'coach');
  const coachText = el('span');
  coach.append(coachText, el('i', 'ctail'));
  stage.append(coach);

  function release() { waiting = null; gi++; kick(); }
  function target() {
    if (!waiting) return null;
    if (waiting.kind === 'start') return start;
    if (waiting.kind === 'answer') return askQ ? askQ.q.el.querySelector('.qopts') : null;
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
    if (pulsing !== t) {
      if (pulsing) pulsing.classList.remove('pulse'); if (t) t.classList.add('pulse'); pulsing = t;
      // The step the visitor must take is always on screen, and a keyboard visitor lands on it.
      if (t) { const r = t.getBoundingClientRect(); if (r.top < 70 || r.bottom > innerHeight - 8) t.scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' }); if (document.activeElement === document.body || stage.contains(document.activeElement)) (t.matches('button') ? t : t.querySelector('button'))?.focus({ preventScroll: true }); }
    }
    coach.classList.toggle('on', !!t);
    if (!t) return;
    const d = waiting.kind === 'answer' ? P[waiting.id] : null;
    coachText.textContent = d ? (d.idea ? 'Its idea. Your call' : 'Only you can decide this. Pick one') : COACH[waiting.kind];
    const sb = stage.getBoundingClientRect(), isAns = waiting.kind === 'answer' && askQ;
    const r = (isAns ? askQ.q.el : t).getBoundingClientRect();
    const below = isAns ? false : r.bottom - sb.top + 60 < sb.height;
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
    if (started && !frozen && !waiting && play < 1) {
      const speed = play < TYPE_END ? (play < TYPED ? 0.016 : 0.011) : (1.5 * (1 - TYPE_END)) / TOTAL;
      let np = play + speed * dt;
      const g = GATES[gi];
      if (g && np >= g.p) { np = g.p; waiting = g; }
      play = Math.min(1, np);
    }
    // Before Try it out, the window shows the finished run behind the hero text.
    render(started ? play : 0);
    moveCursor(replay(clamp(((started ? play : 0) - TYPE_END) / (1 - TYPE_END)) * TOTAL), started ? play : 0);
    placeCoach();
    stage.classList.toggle('ended', started && play >= 1);
    if (started && !frozen && !waiting && play < 1) rafId = requestAnimationFrame(frame);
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
    }
  });
  // Answering: click an option on the question card.
  cv.world.addEventListener('click', (e) => {
    if (waiting && waiting.kind === 'answer' && askQ) {
      const op = e.target.closest('.qopts .op');
      // Send answer sends the option that is picked (the suggested one until the visitor picks another).
      const send = e.target.closest('.qadd');
      if (send && askQ.q.el.contains(send)) { const on = askQ.q.el.querySelector('.qopts .op.pick'); const all = [...askQ.q.el.querySelectorAll('.qopts .op')]; if (on) P[waiting.id].pick = all.indexOf(on); setTimeout(release, 160); return; }
      if (op && askQ.q.el.contains(op)) {
        const all = [...askQ.q.el.querySelectorAll('.qopts .op')], i = all.indexOf(op);
        if (i >= 0) { P[waiting.id].pick = i; setTimeout(release, 160); }
        return;
      }
    }
    // Click any card to open it in the inspector.
    const n = e.target.closest('.gn.ocn');
    if (!n) return;
    userSel = Object.keys(nodes).find((k) => nodes[k].n === n) || null;
    render(play);
  });
  // Switch the whole demo to one story: its goal, cards, questions and learnings. announce tells the rest of the page.
  function loadStory(k, announce) {
    bind(k);
    Object.entries(S.picks).forEach(([id, v]) => { P[id].pick = v; });
    if (k === 'climb') applyIdea('android');
    closeAsk();
    emitted.clear(); landed.clear(); learnNow = []; freshId = ''; using = ''; usingBy = '';
    wtitle.textContent = `Outcome Factory \u2014 ${S.wtitle}`;
    const gt = tb.title.querySelector('.gt'); gt.textContent = S.wtitle; gt.title = S.wtitle;
    goalText.replaceChildren();
    goalSpans(goalText).forEach(([sp, t]) => { sp.textContent = t; sp.classList.add('on'); });
    cText.replaceChildren(); cSpans = goalSpans(cText);
    buildGraph(); buildLearn(); buildOuts(); buildGates();
    addBtn.style.display = S.add ? '' : 'none';
    camKey = ''; tbSig = ''; lastScripted = null;
    play = 0; gi = 0; waiting = null; userSel = null; shownMoment = ''; confettied = false;
    paintLearn();
    if (announce) { document.documentElement.dataset.story = S.id; document.dispatchEvent(new CustomEvent('of:story', { detail: { id: S.id } })); }
    kick();
  }
  // The chooser: shown over the skeleton before anything starts.
  const track = el('div', 'ptrack');
  const pick = el('div', 'pick');
  pick.append(el('h2', 'ph', 'Pick something to build.'), el('p', 'psub', 'Three real runs. You answer the questions.'));
  const pcards = el('div', 'pcards');
  Object.values(STORIES).forEach((v) => {
    const b = el('button', 'pcard'); b.type = 'button'; b.dataset.k = v.ikey;
    const top1 = el('span', 'pr'); top1.append(el('span', 'pt', v.name), el('span', 'ptag', v.tag));
    b.append(top1, el('span', 'pg', v.pitch), el('span', 'pgo', 'Start  \u2192'));
    pcards.append(b);
  });
  pick.append(pcards);
  track.append(pick);
  stage.append(track);
  // The track starts at the window's top and is half a window plus half the chooser tall: the sticky chooser slides from the top to the window's centre, then rests.
  function layoutPick() {
    const h = pick.offsetHeight;
    const OFF = 100;
    track.style.top = `${win.offsetTop + OFF}px`; track.style.left = `${win.offsetLeft}px`; track.style.width = `${win.offsetWidth - 360}px`;
    track.style.height = `${Math.max(h, win.offsetHeight / 2 + h / 2 - OFF)}px`;
    pick.style.top = `max(80px, calc(50vh - ${Math.round(h / 2)}px))`;
  }
  pcards.addEventListener('click', (e) => {
    const b = e.target.closest('.pcard'); if (!b) return;
    loadStory(b.dataset.k, true);
    started = true; stage.classList.remove('idle'); kick();
  });
  addEventListener('resize', layoutPick); addEventListener('load', layoutPick); setTimeout(layoutPick, 0); setTimeout(layoutPick, 600);
  const another = el('button', 'tbtn another', 'Try another');
  ctlBar.append(another);
  another.addEventListener('click', () => {
    closeAsk(); started = false; play = 0; gi = 0; waiting = null; userSel = null;
    stage.classList.remove('ended'); stage.classList.add('idle'); layoutPick(); kick();
  });
  skip.addEventListener('click', () => { started = true; stage.classList.remove('idle'); waiting = null; gi = GATES.length; closeAsk(); play = 1; kick(); });
  replayBtn.addEventListener('click', () => { loadStory(S.ikey, false); started = true; kick(); });
  new IntersectionObserver(([en]) => { visible = en.intersectionRatio > 0.55; if (visible) kick(); }, { threshold: [0, 0.55, 1] }).observe(stage);
  addEventListener('resize', () => { camKey = ''; kick(); });

  // Without scroll to drive it, show the finished plan: reduced motion, or a window that cannot scroll.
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
  loadStory('climb', true);
  addEventListener('load', () => document.dispatchEvent(new CustomEvent('of:story', { detail: { id: S.id } })));
  decide();

  // Test only: ?demo=auto&t=<seconds>[&hold=1] presses Try it out and Start, answers every question with its default, and plays t seconds of the run.
  const qs = new URLSearchParams(location.search);
  if (qs.get('demo') === 'auto') {
    frozen = qs.get('hold') === '1';
    const want = { game: 'climb', app: 'app', growth: 'growth' }[qs.get('story')];
    if (want) loadStory(want, true);
    started = true; stage.classList.remove('idle');
    let T = parseFloat(qs.get('t') || '0');
    while (T > 0 && play < 1) {
      if (waiting) { if (T < 1.5) break; T -= 1.5; waiting = null; gi++; continue; }
      const speed = play < TYPE_END ? (play < TYPED ? 0.016 : 0.011) : (1.5 * (1 - TYPE_END)) / TOTAL;
      let np = play + speed * 0.05;
      const g = GATES[gi];
      if (g && np >= g.p) { np = g.p; waiting = g; }
      play = Math.min(1, np);
      T -= 0.05;
    }
    kick();
    const jump = () => { story.scrollIntoView({ block: 'start' }); };
    jump(); setTimeout(jump, 400); setTimeout(jump, 1200);
  }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', story3); else story3();
