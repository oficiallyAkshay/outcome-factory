// The note check (scripts/note-check.mjs): a feature's note drawn on the What's new page at 1440, 1000 and 700 px in
// headless Chrome and held to the release note guide's checks. The five benchmark notes pass; a note with a raster
// picture, a ringed focus, two accents, 8 px drawing text or a step that marks no control fails, each for its reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { amberMarks, appActions, asks, benchmarks, cardFaults, chromePath, check, MAX_WORDS, page, render, sourceFaults, WIDTHS } from '../scripts/note-check.mjs';
import { buildRelease, REWRITES } from '../scripts/release-notes.mjs';

// CI runners carry Chrome; a machine without it skips the page checks, never in CI.
const skip = !chromePath() && !process.env.CI ? 'no Chrome on this machine' : false;

// A drawn pane on the dot grid: its head, an amber tab, grey bars; it bleeds off the bottom edge only.
const svg = ({ extra = '', size = 14 } = {}) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 384">
<defs><pattern id="dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="rgba(255,255,255,.08)"/></pattern></defs>
<rect width="640" height="384" fill="#0D1117"/><rect width="640" height="384" fill="url(#dots)"/>
<g font-family="Inter, sans-serif"><path d="M120 400 V70 a10 10 0 0 1 10 -10 H510 a10 10 0 0 1 10 10 V400" fill="#141516" stroke="#34343A"/>
<text x="150" y="110" font-size="${size}" fill="#F7F8F8">Themes</text><rect x="150" y="118" width="58" height="2" fill="#E0A458"/>
<rect x="150" y="150" width="240" height="8" rx="4" fill="#33363c"/><rect x="150" y="170" width="180" height="8" rx="4" fill="#33363c"/>${extra}</g></svg>`;
const note = (title, over = {}) => ({ title, sentence: 'Pick a theme for the app from Settings.', svg: svg(), steps: [{ target: '.st-nav', text: 'Open Settings.', until: 'click' }], ...over });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
// The shape of a picture the guide refuses: a side drawer drawn as a mock (every label a word), two amber marks (the border of
// the Amount box and the Save button), and text wider than the pill and the button it sits in. Made-up labels; the faults are the same.
const mock = ({ words = true, amber2 = true, wide = true } = {}) => svg({ extra: [
  '<rect x="340" y="30" width="280" height="320" rx="10" fill="#141516" stroke="#34343A"/>',
  ...(words ? ['Goal', 'Time', 'Below', 'Hold for', 'Pass', 'Earliest met', 'Amount', 'Notes'] : []).map((w, i) =>
    `<text x="358" y="${58 + i * 22}" font-size="15" fill="#A4A9B2">${w}</text>`),
  `<rect x="460" y="190" width="150" height="24" rx="5" fill="#18191b" stroke="${words ? '#E0A458' : '#34343A'}"/>`,
  `<rect x="358" y="236" width="80" height="26" rx="13" fill="#2a2c31"/><text x="368" y="254" font-size="15" fill="#F7F8F8">${wide ? 'held for seven days' : 'held 7 d'}</text>`,
  amber2 ? '<rect x="520" y="300" width="96" height="30" rx="6" fill="#E0A458"/><text x="528" y="320" font-size="15" fill="#0D1117">Save changes</text>'
    : '<rect x="520" y="300" width="96" height="30" rx="6" fill="#33363c"/><text x="548" y="320" font-size="15" fill="#F7F8F8">Save</text>',
  ...(words ? ['Rows', 'Edit', 'Proof', 'Check', 'Soon', 'Later'].map((w, i) => `<text x="${470 + (i % 3) * 50}" y="${240 + Math.floor(i / 3) * 22}" font-size="15" fill="#A4A9B2">${w}</text>`) : []),
].join('\n') });
const NOTES = [
  note('Clean note'),
  note('Raster note', { svg: svg({ extra: `<image x="150" y="200" width="200" height="100" href="data:image/png;base64,${PNG.toString('base64')}"/>` }) }),
  note('Ringed note', { svg: svg({ extra: '<rect x="140" y="92" width="80" height="34" rx="6" fill="none" stroke="#E0A458" stroke-width="2"/>' }) }),
  note('Two accents note', { svg: svg({ extra: '<rect x="150" y="200" width="60" height="8" rx="4" fill="#4F9DFF"/>' }) }),
  note('Small text note', { svg: svg({ size: 8 }) }),
  note('Lost step note', { steps: [{ target: '.st-nav', text: 'Open Settings.', until: 'click' }, { target: 'button.no-such-control', text: 'Theme picker.' }] }),
  note('No until note', { steps: [{ target: '.oc-card', text: 'Open any outcome.' }, { target: '.gside', text: 'Its pane shows what it did.' }] }),
  note('Unknown until note', { steps: [{ target: '.oc-card', text: 'Open any outcome.', until: 'hover' }, { target: '.oc-card', text: 'Pick Stop sign.', until: '.oc-card' }, { target: '.st-card', text: 'Click the card.', until: 'click' }] }),
  note('Hover no until note', { steps: [{ target: '.gn.ocn .tsz', text: 'Hover a card and pick S.' }] }),
  note('Hover until note', { steps: [{ target: '.gn.ocn .tsz', text: 'Hover a card and pick S.', until: '[data-did~="text-size"]' }] }),
  note('Drag no until note', { steps: [{ target: '.oc-card', text: 'Drag a card.' }] }),
  note('Drag until note', { steps: [{ target: '.oc-card', text: 'Drag a card.', until: '[data-did~="card-move"]' }] }),
  note('Part until note', { steps: [{ target: '.oc-card', text: 'Open any outcome.', until: '.gside' }, { target: '.tbtn.gsign', text: 'Pick Stop sign.', until: 'click' }] }),
  note('Mock drawer note', { svg: mock() }),
  note('Skeleton drawer note', { svg: mock({ words: false, amber2: false, wide: false }) }),
  note('Next check note', { steps: [{ target: '.oc-row[data-line]', text: 'Hover a line with a fingerprint.', until: '[data-did~="line-card"]' }, { target: '.lc-nx', text: 'Its next check shows here.' }] }),
];
// The notes are checked on first use, not in a before hook: a browser that never starts fails the tests that read the
// result, by name, and no test of another file in the shared process.
let checked;
const faultsOfAll = () => checked ??= check(NOTES);
const of = async title => (await faultsOfAll()).filter(f => f.startsWith(`${title}: `));

test('the five benchmark notes pass every check at 1440, 1000 and 700 px', { skip }, async () => {
  assert.equal(benchmarks().length, 5);
  assert.deepEqual(await check([]), []);
  // Each width was drawn and measured, not passed by default: every card has its text size and its room.
  const seen = await render(page(benchmarks()), []);
  assert.deepEqual(Object.keys(seen).map(Number).sort(), [...WIDTHS].sort());
  for (const w of WIDTHS) for (const c of seen[w].cards) assert.ok(c.textPx >= 10 && c.room, `${w}: card ${c.i} measured`);
});

// Every note the release feed carries with a drawn picture (scripts/note-rewrites.json): the picture and its walkthrough are
// held to the same checks as a pull request's note, drawn beside the benchmark notes.
test('every drawn rewrite in scripts/note-rewrites.json passes every check at 1440, 1000 and 700 px', { skip }, async () => {
  const drawn = REWRITES.filter(r => r.picture).map(r => ({ title: r.title, sentence: r.sentence, steps: r.steps,
    svg: readFileSync(new URL(`../${r.picture}`, import.meta.url), 'utf8') }));
  assert.ok(drawn.length >= 15, `${drawn.length} drawn rewrites`);
  assert.equal(new Set(REWRITES.filter(r => r.picture).map(r => r.picture)).size, drawn.length, 'each drawn note has its own picture');
  assert.deepEqual(await check(drawn, { benchmarks: [] }), []);
});

test('a clean note passes, so each failure below is for its own reason', { skip }, async () => {
  assert.deepEqual(await of('Clean note'), []);
});

test('a raster picture fails', { skip }, async () => {
  assert.ok((await of('Raster note')).some(f => /raster image or a screenshot/.test(f)), (await faultsOfAll()).join('\n'));
  assert.match(sourceFaults(PNG.toString('latin1'))[0], /no drawn svg/, 'a PNG named .svg fails');
});

test('a ring round the focus fails', { skip }, async () => {
  assert.deepEqual(await of('Ringed note'), ['Ringed note: the picture has an outline, ring or lit box round its focus: draw the focus in the accent colour instead']);
});

test('two accent colours fail', { skip }, async () => {
  assert.deepEqual(await of('Two accents note'), ["Two accents note: the picture uses 2 accent colours: keep one (amber), with the app's greys and status colours"]);
});

test('8 px drawing text fails at the smallest card', { skip }, async () => {
  const small = await of('Small text note');
  assert.ok(small.length && small.every(f => /text in the picture is [\d.]+ px at \d+ px: it needs at least 10 px/.test(f)), small.join('\n'));
});

test('a step that marks no control of the app fails', { skip }, async () => {
  assert.deepEqual(await of('Lost step note'), ['Lost step note: the step "Theme picker." marks "button.no-such-control", which is no control of the app (docs/design/app-controls.html)']);
});

test('a step that asks for an action fails with no until, or with an until that names no action the app reports', { skip }, async () => {
  assert.deepEqual(await of('No until note'), ['No until note: the step "Open any outcome." asks the user to do something but has no until: add "until": "click" (the app moves on when its control is clicked) or "until": "<a part that shows>", from the actions in docs/design/app-actions.json']);
  assert.deepEqual(await of('Unknown until note'), [
    'Unknown until note: the step "Open any outcome." waits for "hover", which is no action the app reports: use "click" on a control that docs/design/app-actions.json lists, or a part that it lists as shown',
    'Unknown until note: the step "Pick Stop sign." waits for ".oc-card", which is no action the app reports: use "click" on a control that docs/design/app-actions.json lists, or a part that it lists as shown',
    'Unknown until note: the step "Click the card." waits for a click on ".st-card", which is no control the app reports a click on: mark a control that docs/design/app-actions.json lists, or add the action there',
  ]);
  assert.deepEqual(await of('Part until note'), [], 'a part that shows and a click on a listed control both move on');
});

// A step asks when an action verb or a key combination is anywhere in its text, in any case; a step that only tells does not.
test('a step asks for an action by any action verb or key combination anywhere in its text', () => {
  for (const t of ['Hover a card and pick S', 'Drag a card', 'Hold Cmd and drag a box', 'Write up to 80 characters.', 'Choose Jira Cloud as the board.',
    'Turn  on GitHub issues.', 'With sharing off, the app asks once. Tap Send on that ask.', 'Cmd+Z on a work stream graph undoes the last change.',
    'Cmd-drag a box.', '⌘Z undoes it.', 'Press Check now.', 'OPEN Statuses.', 'Then double-click the note.'])
    assert.equal(asks(t), true, t);
  for (const t of ['Its pane shows what it did.', 'Every step lists the status it moves a ticket to.', 'A change takes effect at once.',
    'When your Mac runs hot, this says so.', 'Drop-down lists name the statuses.', 'The selected cards move together.'])
    assert.equal(asks(t), false, t);
});

test('a step such as "Hover a card and pick S" or "Drag a card" fails with no until, and passes with an until the app reports', { skip }, async () => {
  const idle = text => `the step "${text}" asks the user to do something but has no until`;
  assert.ok((await of('Hover no until note')).some(f => f.includes(idle('Hover a card and pick S.'))), (await faultsOfAll()).join('\n'));
  assert.ok((await of('Drag no until note')).some(f => f.includes(idle('Drag a card.'))), (await faultsOfAll()).join('\n'));
  assert.deepEqual(await of('Hover until note'), []);
  assert.deepEqual(await of('Drag until note'), []);
});

// The feed the next release builds: the published v0.37.4 feed with scripts/note-rewrites.json applied. No step in it asks for
// an action without an until the app reports, and every step marks a control of the app.
test('the feed the release builds from note-rewrites.json has no step that asks without an until the app reports', { skip }, async () => {
  const feed = JSON.parse(readFileSync(new URL('./fixtures/notes-v0.37.4.json', import.meta.url), 'utf8'));
  const entries = buildRelease({ repo: 'o/r', version: '0.38.0', date: '2026-12-18', feed }).feed.entries;
  const steps = entries.flatMap(e => (e.steps ?? []).map(s => ({ ...s, note: `${e.version} ${e.title}` })));
  assert.ok(steps.length >= 25, `${steps.length} steps`);
  const acts = appActions();
  assert.deepEqual(steps.filter(s => !s.until && asks(s.text, acts)).map(s => `${s.note}: ${s.text}`), []);
  const seen = await render(page([]), steps.map(({ target, until }) => ({ target, until })), { widths: [1440] });
  assert.deepEqual(seen[1440].missing, []);
  assert.deepEqual(seen[1440].unreported, []);
});

test('a note that moves, shows a terminal, bleeds off two edges or lacks a part fails', { skip }, async () => {
  const more = await check([
    note('Moving note', { svg: svg({ extra: '<animate attributeName="x" from="0" to="10" dur="1s"/>' }) }),
    note('Terminal note', { svg: svg({ extra: '<text x="150" y="230" font-size="14" font-family="Menlo, monospace" fill="#A4A9B2">$ of run</text>' }) }),
    note('Bleeding note', { svg: svg({ extra: '<rect x="500" y="40" width="200" height="40" fill="#33363c"/>' }) }),
    note('Bare note', { svg: null, steps: [] }),
  ], { benchmarks: [] });
  const has = (t, re) => assert.ok(more.some(f => f.startsWith(t) && re.test(f)), `${t} ${re}\n${more.join('\n')}`);
  has('Moving note', /moves/);
  has('Terminal note', /terminal/);
  has('Bleeding note', /bleeds off 2 edges/);
  has('Bare note', /no picture/);
  has('Bare note', /no walkthrough/);
});

test('the gate reads the note from the pull request: the picture from its files, and a fix or no-note feature passes', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-head-'));
  try {
    mkdirSync(join(dir, '.github/notes'), { recursive: true });
    writeFileSync(join(dir, '.github/notes/theme.svg'), svg());
    const run = body => { try { return { code: 0, out: execFileSync('node', ['scripts/note-check.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PR_BODY: body, HEAD_DIR: dir }, encoding: 'utf8', stdio: 'pipe' }) }; } catch (e) { return { code: e.status, out: e.stderr }; } };
    const body = (pic, target = '.st-nav', until = ', "until": "click"') => `Kind: feature\nTitle: Pick a theme\nNote: Pick a theme for the app from Settings.\nPicture: ${pic}\nSteps: [{"target": "${target}", "text": "Open Settings."${until}}]`;
    assert.equal(run(body('.github/notes/theme.svg')).code, 0);
    const bad = run(body('.github/notes/theme.svg', '.gone'));
    assert.equal(bad.code, 1);
    assert.match(bad.out, /"\.gone", which is no control of the app/);
    const idle = run(body('.github/notes/theme.svg', '.st-nav', ''));
    assert.equal(idle.code, 1);
    assert.match(idle.out, /the step "Open Settings\." asks the user to do something but has no until/);
    assert.match(run(body('../outside.svg')).out, /the note has no picture/, 'a path outside the pull request reads nothing');
    assert.match(run('Kind: fix').out, /no note to check/);
    assert.match(run('Kind: feature\nNo note: a new API route').out, /no note to check/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the gate runs the base\'s note check on every pull request, reading the pull request\'s files only for its picture', () => {
  const gate = readFileSync(new URL('../.github/workflows/gate.yml', import.meta.url), 'utf8');
  const job = gate.slice(gate.indexOf('\n  note:'), gate.indexOf('\n  gate:'));
  assert.match(job, /if: github\.event_name == 'pull_request'/);
  assert.match(job, /ref: '\$\{\{ github\.event\.pull_request\.base\.sha \}\}', path: base/);
  assert.match(job, /then node base\/scripts\/note-check\.mjs;/);
  assert.match(job, /PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}\n\s+HEAD_DIR: head/);
  assert.doesNotMatch(gate, /Motion|motion/, 'the gate asks for no motion or still');
});

// A stand-in browser is a shell script: it hangs on its first start (no debugging address) and, when asked, runs the real
// Chrome from its second.
const standIn = (dir, body) => { const f = join(dir, 'chrome.sh'); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };

test('a browser that gives no address is stopped and started once more, and the second start is used', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-start-'));
  try {
    const marker = join(dir, 'tried');
    const chrome = standIn(dir, `if [ ! -e "${marker}" ]; then : > "${marker}"; exec sleep 60; fi\nexec "${chromePath()}" "$@"`);
    const seen = await render(page(benchmarks()), [], { chrome, widths: [1440], startTimeout: 3000 });
    assert.ok(seen[1440].cards.length > 0, 'the page was measured on the second start');
    assert.ok(readFileSync(marker, 'utf8') === '', 'the first start ran and was given up');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a browser that never starts fails render with the start error, after one more try', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-start-'));
  try {
    const log = join(dir, 'starts');
    const chrome = standIn(dir, `echo x >> "${log}"\nexec sleep 60`);
    await assert.rejects(render('<body></body>', [], { chrome, widths: [1440], startTimeout: 300 }), /Chrome did not start/);
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2, 'started twice, then failed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a browser that never starts fails only the tests that use it: a test of the shared process that does not still passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-start-'));
  try {
    const chrome = standIn(dir, 'exec sleep 60');
    const script = fileURLToPath(new URL('../scripts/note-check.mjs', import.meta.url));
    const other = join(dir, 'other.test.mjs'), user = join(dir, 'user.test.mjs');
    writeFileSync(other, "import { test } from 'node:test';\ntest('another file test', () => {});\n");
    writeFileSync(user, `import { test } from 'node:test';
import { check } from ${JSON.stringify(script)};
let checked;
const result = () => checked ??= check([], { chrome: ${JSON.stringify(chrome)}, startTimeout: 200 });
test('first user of the browser', async () => { await result(); });
test('second user of the browser', async () => { await result(); });
test('a test that needs no browser', () => {});
`);
    // A runner started inside a test run must not take the outer run's context, or it prints nothing.
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const out = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', other, user], { encoding: 'utf8', env }).stdout;
    assert.match(out, /^not ok \d+ - first user of the browser/m);
    assert.match(out, /^not ok \d+ - second user of the browser/m);
    assert.match(out, /^ok \d+ - another file test/m);
    assert.match(out, /^ok \d+ - a test that needs no browser/m);
    assert.match(out, /^# fail 2$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a step that waits for a click on Start preview is a control the app reports', async () => {
  const steps = [{ target: '[data-act="previewstart"]', until: 'click' }];
  const seen = await render(page([]), steps, { widths: [1440] });
  assert.deepEqual(seen[1440].missing, []);
  assert.deepEqual(seen[1440].unreported, []);
});

test('a step that points at the Open preview link is a control the app reports', async () => {
  const steps = [{ target: '[data-open-preview]', text: 'This link leads to the running site in a new tab.' }];
  const seen = await render(page([]), steps, { widths: [1440] });
  assert.deepEqual(seen[1440].missing, []);
});

test('render leaves no pipe open once it returns', { skip }, async () => {
  const pipes = () => process.getActiveResourcesInfo().filter(r => r === 'PipeWrap').length;
  for (let i = 0; i < 4; i++) {
    const before = pipes();
    await render(page([]), [], { widths: [1440] });
    await new Promise(r => setImmediate(r));
    assert.ok(pipes() <= before, `round ${i}: ${pipes() - before} pipe still open`);
  }
});

test('the controls page lists the Home pause bar, so a Home step can mark it', () => {
  const controls = readFileSync(new URL('../docs/design/app-controls.html', import.meta.url), 'utf8');
  assert.match(controls, /class="hx-gap"/);
});

test('a step can mark the proof card\'s next-check part', { skip }, async () => {
  assert.deepEqual(await of('Next check note'), []);
});

// The three faults the guide's checks add (the Edit proof picture of 0.168.0 broke all three and passed the check).
test('a picture of words, two amber marks and text wider than its shape fails each of the three, naming the text', { skip }, async () => {
  const f = await of('Mock drawer note');
  assert.ok(f.some(x => /"held for seven days" runs past the edge of the rect it sits in/.test(x)), f.join('\n'));
  assert.ok(f.some(x => /"Save changes" runs past the edge of the rect it sits in/.test(x)), f.join('\n'));
  assert.ok(f.some(x => /^Mock drawer note: the picture has 3 amber marks \(rect; rect; \"Save changes\"\)/.test(x) || /amber marks/.test(x)), f.join('\n'));
  assert.ok(f.some(x => new RegExp(`draws \\d+ words as text: keep ${MAX_WORDS} at most`).test(x)), f.join('\n'));
});

test('the same drawer as a skeleton, with one amber mark and text inside its shapes, passes', { skip }, async () => {
  assert.deepEqual(await of('Skeleton drawer note'), []);
});

test('amber pieces that touch are one mark and a piece far off is another', () => {
  const p = (x0, x1, what) => ({ x0, x1, y0: 0, y1: 10, what });
  assert.deepEqual(amberMarks([p(0, 50, 'a'), p(80, 120, 'b'), p(150, 190, 'c')]).length, 1, 'chained within the gap');
  assert.equal(amberMarks([p(0, 50, 'a'), p(300, 350, 'b')]).length, 2);
  assert.equal(amberMarks([]).length, 0);
  assert.deepEqual(cardFaults({ amber: [p(0, 50, 'a')], words: MAX_WORDS, textPx: 12, room: { left: 20, top: 20, right: 20, bottom: 20 }, cut: [] }, 1000), []);
});

test('text past the picture edge fails on a side that does not bleed, and passes on one that does', { skip }, async () => {
  const wide = x => svg({ extra: `<text x="${x}" y="300" font-size="14" fill="#F7F8F8">A very long label that runs off</text>` });
  const out = await check([note('Off the edge', { svg: wide(540) }), note('Inside', { svg: wide(200) })], { benchmarks: [] });
  assert.ok(out.some(f => /^Off the edge: "A very long label that runs off" runs past the edge of the picture/.test(f)), out.join('\n'));
  assert.deepEqual(out.filter(f => f.startsWith('Inside:')), []);
});
