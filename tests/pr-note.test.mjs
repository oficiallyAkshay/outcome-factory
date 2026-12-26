// A pull request marked feature carries its note: a title of 2 to 6 words, one sentence, a drawn picture and its walkthrough
// steps. No motion or still is asked for. The gate check fails a feature without them; a fix needs nothing. The release reads
// it by pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { noteOf, noteGap, stepsOf } from '../scripts/pr-kind.mjs';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
// A drawn picture and its walkthrough, the lines a feature's note ends with.
const DRAWN = 'Picture: .github/notes/export.svg\nSteps: [{"target": ".oc-card", "text": "Open a board."}]';
const gate = (body, env = {}) => {
  try { return { code: 0, out: execFileSync('node', ['scripts/pr-kind.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PR_BODY: body, ...env }, encoding: 'utf8', stdio: 'pipe' }) }; }
  catch (e) { return { code: e.status, out: String(e.stderr) }; }
};

test('the note is read from the description: one line, its motion, or its still and the reason the motion failed', () => {
  assert.deepEqual(noteOf('Closes T-1\n\nTitle: Export a board\nNote: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature'),
    { title: 'Export a board', note: 'Export a board as CSV', motion: '.github/notes/export.gif', still: null, reason: null, picture: null, steps: null, none: null });
  assert.deepEqual(noteOf('Note: Export\r\nStill: https://example.com/a.png\r\nMotion failed: no display on the build machine\r\n'),
    { title: null, note: 'Export', motion: null, still: 'https://example.com/a.png', reason: 'no display on the build machine', picture: null, steps: null, none: null });
  assert.deepEqual(noteOf('nothing here'), { title: null, note: null, motion: null, still: null, reason: null, picture: null, steps: null, none: null });
});

test('a feature with no note, or with a note but no drawn picture and walkthrough, fails the gate check', () => {
  const cases = {
    'no note': 'Closes T-1\n\nKind: feature',
    'note, nothing else': 'Title: Export a board\nNote: Export a board as CSV\nKind: feature',
    'motion, no note': 'Motion: .github/notes/export.gif\nKind: feature',
    'still with no reason': 'Title: Export a board\nNote: Export a board as CSV\nStill: .github/notes/export.png\nKind: feature',
    'reason with no still': 'Title: Export a board\nNote: Export a board as CSV\nMotion failed: no display\nKind: feature',
    'motion that is a picture': 'Title: Export a board\nNote: Export a board as CSV\nMotion: .github/notes/export.png\nKind: feature',
    'still that is a text file': 'Title: Export a board\nNote: Export\nStill: notes.txt\nMotion failed: no display\nKind: feature',
    'two notes': `Note: one\nNote: two\n${DRAWN}\nKind: feature`,
    'a motion in place of the picture': 'Title: Export a board\nNote: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature',
    'a still and a reason in place of the picture': 'Title: Export a board\nNote: Export a board as CSV\nStill: .github/notes/export.png\nMotion failed: no display\nKind: feature',
    'the template left as it is': read('.github/pull_request_template.md').replace('Kind: fix\n', ''),
  };
  for (const [name, body] of Object.entries(cases)) {
    assert.ok(noteGap(body), `${name}: a gap is named`);
    const r = gate(body);
    assert.equal(r.code, 1, `${name}: the gate check fails`);
    assert.match(r.out, /feature/, name);
  }
});

test('no motion or still is asked for: a motion alone fails, and the gate names the picture, never a motion', () => {
  const r = gate('Title: Export a board\nNote: Export a board as CSV\nMotion: https://github.com/o/r/assets/1/export.mp4\nKind: feature');
  assert.equal(r.code, 1);
  assert.match(r.out, /no drawn picture: add "Picture: <a \.svg/);
  assert.match(r.out, /No motion or still is needed/);
  assert.match(gate('Closes T-1\n\nKind: feature').out, /^(?![\s\S]*Motion:)/, 'the gate asks for no motion');
  const body = read('.github/pull_request_template.md').replace('Kind: fix\n', '') + `\nTitle: Export a board\nNote: Export a board as CSV\n${DRAWN}\n`;
  assert.equal(noteGap(body), null);
  assert.deepEqual(gate(body), { code: 0, out: 'kind: feature\n' });
  assert.doesNotMatch(read('.github/pull_request_template.md'), /Motion|Still:/, 'the template asks for no motion or still');
});

test('a feature with a drawn picture and its walkthrough steps passes; a picture that is no .svg or steps that are no list fail', () => {
  const steps = 'Steps: [{"target": ".tbtn.gsign", "text": "Pick Stop sign.", "until": "click"}, {"target": "#graph", "text": "The cards after it wait."}]';
  const note = 'Title: Stop work at a card\nNote: Stop work at a card and every card after it\n';
  for (const body of [`${note}Picture: .github/notes/stop-sign.svg\n${steps}\nKind: feature`, `${note}Picture: https://example.com/stop.svg\n${steps}\nKind: feature`]) {
    assert.equal(noteGap(body), null, body);
    assert.deepEqual(gate(body), { code: 0, out: 'kind: feature\n' });
  }
  assert.deepEqual(stepsOf(steps.slice(7)), [{ target: '.tbtn.gsign', text: 'Pick Stop sign.', until: 'click' }, { target: '#graph', text: 'The cards after it wait.' }]);
  const bad = {
    'picture that moves': `${note}Picture: .github/notes/stop-sign.gif\n${steps}\nKind: feature`,
    'picture with no steps': `${note}Picture: .github/notes/stop-sign.svg\nKind: feature`,
    'steps with no picture': `${note}${steps}\nKind: feature`,
    'steps that are no JSON': `${note}Picture: a.svg\nSteps: open the menu\nKind: feature`,
    'an empty list': `${note}Picture: a.svg\nSteps: []\nKind: feature`,
    'a step with no target': `${note}Picture: a.svg\nSteps: [{"text": "Pick it."}]\nKind: feature`,
    'a step with an unknown part': `${note}Picture: a.svg\nSteps: [{"target": "#a", "text": "Pick it.", "wait": 3}]\nKind: feature`,
  };
  for (const [name, body] of Object.entries(bad)) {
    assert.ok(noteGap(body), name);
    const r = gate(body);
    assert.equal(r.code, 1, `${name}: the gate check fails`);
    assert.match(r.out, /Picture|Steps/, name);
  }
});

test('a fix passes with no note', () => {
  assert.equal(noteGap('Closes T-1\n\nKind: fix'), null);
  assert.deepEqual(gate('Closes T-1\n\nKind: fix'), { code: 0, out: 'kind: fix\n' });
});

test('the build result carries the note and the engine writes it into the feature pull request it opens', async () => {
  const r = parseResult('RESULT: {"status":"done","result":"r","prKind":"feature","note":"Export a board as CSV","picture":".github/notes/x.svg"}');
  assert.equal(r.note, 'Export a board as CSV');
  assert.match(CONTRACT, /"note"/);
  assert.doesNotMatch(CONTRACT, /"motion"|"still"|"motionFailed"/, 'the contract asks for no motion or still');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build', title: 'Add export' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/12'; } } });
  // A note the gate check would refuse (an older result: a motion, no drawn picture) opens no pull request: it goes back to the build.
  await assert.rejects(code['github.pr.open']({ db, run: 'T-1#1', ticket: db.ticket('T-1'), step: {},
    outputs: { make: { status: 'done', result: 'r', prKind: 'feature', title: 'Export a board', note: 'Export a board as CSV', motion: '.github/notes/export.gif' } } }),
  e => /no drawn picture/.test(e.sendBack));
  assert.equal(body, undefined, 'no pull request took the refused note');
  const steps = [{ target: '.tbtn.gsign', text: 'Pick Stop sign.', until: 'click' }];
  const drawn = parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'r', prKind: 'feature', title: 'Stop work at a card', note: 'Stop work at a card and every card after it', picture: '.github/notes/stop.svg', steps })}`);
  assert.match(CONTRACT, /"picture"/);
  await code['github.pr.open']({ db, run: 'T-1#1', ticket: db.ticket('T-1'), step: {}, outputs: { make: { ...drawn, motion: '.github/notes/stop.gif' } } });
  assert.doesNotMatch(body, /Motion|\.gif/, 'an older result\'s motion is not written');
  assert.match(body, /\nPicture: \.github\/notes\/stop\.svg\nSteps: \[\{"target":"\.tbtn\.gsign","text":"Pick Stop sign\.","until":"click"\}\]\n/);
  assert.equal(noteGap(body), null, 'a drawn picture and its steps pass the gate check');
});

test('the build runbook tells the agent to write the note and draw its picture and steps when it marks a pull request feature, and asks for no motion', () => {
  const build = read('template/index/build.md');
  assert.match(build, /"note"/);
  assert.match(build, /"picture"/);
  assert.match(build, /"steps"/);
  assert.match(build, /\.github\/notes\//);
  assert.doesNotMatch(build, /motion/i);
});

test('a note that breaks the plain-writing guide fails the gate check, naming the rule it breaks', async () => {
  const { noteFaults } = await import('../scripts/plain-note.mjs');
  const body = note => `Title: Export a board\nNote: ${note}\n${DRAWN}\nKind: feature`;
  const twoSentences = 'Export a board as CSV. It opens in any spreadsheet.';
  assert.deepEqual(noteFaults(twoSentences, []), ['Rule 1, one sentence: the note has 2 sentences.']);
  let r = gate(body(twoSentences));
  assert.equal(r.code, 1);
  assert.match(r.out, /plain-writing\.md/);
  assert.match(r.out, /Rule 1, one sentence/);

  // A made-up private word, given the way the leak scan reads its list.
  const leaky = 'Export a board as CSV for zorblaxian';
  assert.deepEqual(noteFaults(leaky, ['zorblax']), ['Rule 6, nothing private: the note holds a word or address the leak scan forbids.']);
  assert.deepEqual(noteFaults(`Send the board to someone${'@'}example.org`, []), ['Rule 6, nothing private: the note holds a word or address the leak scan forbids.']);
  try { execFileSync('node', ['scripts/pr-kind.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PR_BODY: body(leaky), OF_LEAK_WORDS: 'zorblax' }, encoding: 'utf8', stdio: 'pipe' }); assert.fail('passed'); }
  catch (e) { assert.equal(e.status, 1); assert.match(String(e.stderr), /Rule 6, nothing private/); }

  assert.match(noteFaults('The board is exported as CSV', [])[0], /^Rule 3, active voice: "is exported"/);
  assert.match(noteFaults('Leverage a seamless export of a board', [])[0], /^Rule 5, no jargon: the note uses "leverage", "seamless"/);
  assert.match(noteFaults(Array(26).fill('word').join(' '), [])[0], /^Rule 2, short sentences: the note has 26 words/);
});

test('a plain one-line note passes; a dot inside a version or file name ends no sentence', async () => {
  const { noteFaults } = await import('../scripts/plain-note.mjs');
  for (const note of ['Export a board as CSV', 'Export a board as CSV.', 'Open v1.2 boards and attach a.gif files to a card'])
    assert.deepEqual(noteFaults(note, ['zorblax']), [], note);
  assert.deepEqual(gate(`Title: Export a board\nNote: Export a board as CSV\n${DRAWN}\nKind: feature`), { code: 0, out: 'kind: feature\n' });
});

test('the plain-writing guide is public, in docs/, and lists the rules the check names', () => {
  const guide = read('docs/plain-writing.md');
  for (const rule of ['One sentence', 'Short sentences', 'Active voice', 'One name per thing', 'No jargon', 'Nothing private'])
    assert.match(guide, new RegExp(`\\*\\*${rule}\\*\\*`), rule);
  assert.match(read('AGENTS.md'), /docs\/plain-writing\.md/);
});

test('the review runbook holds the feature-note rule, and its fixed examples pass or fail the note check as it says', async () => {
  const { vagueNote } = await import('../scripts/plain-note.mjs');
  const review = read('template/index/review.md');
  assert.match(review, /## Feature note/);
  assert.match(review, /picture must show that change/);
  assert.doesNotMatch(review, /motion/i);
  const rows = [...review.matchAll(/^\| (.+?) \| (fail: vague|pass) \|$/gm)].map(m => [m[1], m[2]]);
  assert.ok(rows.some(([note, verdict]) => note === 'Improves your workflow.' && verdict === 'fail: vague'), 'the runbook fails "Improves your workflow." as vague');
  assert.ok(rows.filter(r => r[1] === 'pass').length >= 2 && rows.filter(r => r[1] !== 'pass').length >= 2, 'both kinds of example are listed');
  for (const [note, verdict] of rows) assert.equal(vagueNote(note) ? 'fail: vague' : 'pass', verdict, note);
});

test('the note step fails "Improves your workflow." as vague and passes a specific note, in the review check and the gate', async () => {
  const { vagueNote, noteFaults } = await import('../scripts/plain-note.mjs');
  assert.match(vagueNote('Improves your workflow.'), /^Rule 7, says what changes/);
  assert.equal(vagueNote('Export a board as CSV'), null);
  assert.deepEqual(noteFaults('Improves your workflow.', []), [vagueNote('Improves your workflow.')]);
  const r = gate(`Title: Export a board\nNote: Improves your workflow.\n${DRAWN}\nKind: feature`);
  assert.equal(r.code, 1);
  assert.match(r.out, /Rule 7, says what changes/);
  assert.deepEqual(gate(`Title: Export a board\nNote: Export a board as CSV\n${DRAWN}\nKind: feature`), { code: 0, out: 'kind: feature\n' });
  assert.match(read('docs/plain-writing.md'), /\*\*Says what changes\*\*/);
});

// The release note guide (docs/design/illustrations.md): a title of 2 to 6 words, no note about What's new, no repeats, and
// no note on a change only a developer feels.
const feature = (title, note = 'Export a board as CSV from its menu') =>
  `${title === null ? '' : `Title: ${title}\n`}Note: ${note}\n${DRAWN}\nKind: feature`;

test('the note check refuses a feature with no title', () => {
  assert.match(noteGap(feature(null)), /Rule 8, a title: the note has no title/);
  const r = gate(feature(null));
  assert.equal(r.code, 1);
  assert.match(r.out, /Rule 8, a title/);
});

test('the note check refuses a title of 7 words, and of 1, and passes 2 and 6', () => {
  assert.match(noteGap(feature('Export any board you own as CSV')), /Rule 8, a title: the title has 7 words; it needs 2 to 6/);
  assert.match(noteGap(feature('Export')), /the title has 1 word;/);
  assert.equal(gate(feature('Export any board you own as CSV')).code, 1);
  assert.equal(noteGap(feature('Export boards')), null);
  assert.equal(noteGap(feature('Export any board as a CSV')), null);
});

test("the note check refuses a note about What's new itself", () => {
  assert.match(noteGap(feature("See what's new", 'Open a page that lists every new power')), /Rule 9, not about What's new: the title/);
  assert.match(noteGap(feature('Find new powers', "Open What's new from the menu to see every change")), /Rule 9, not about What's new: the note/);
  assert.match(noteGap(feature('Read every change', 'Read the release notes in the app')), /Rule 9/);
  assert.equal(gate(feature("See what's new")).code, 1);
});

test('the note check refuses a title the notes feed already holds, in any case, read from NOTES_FEED in the gate', () => {
  const taken = ['Export a board', 'Pick a theme'];
  assert.match(noteGap(feature('export a board.'), { taken }), /Rule 10, no repeats: the notes feed already has the title "export a board\."/);
  assert.equal(noteGap(feature('Export a lane'), { taken }), null);
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const path = join(dir, 'notes.json');
  writeFileSync(path, JSON.stringify({ entries: [{ version: '0.5.0', date: '2026-12-11', title: 'Export a board', line: 'x', media: { kind: 'none' } }, { version: '0.4.0', date: '2026-12-10', line: 'Older note with no title', media: { kind: 'none' } }] }));
  const r = gate(feature('Export a board'), { NOTES_FEED: path });
  assert.equal(r.code, 1);
  assert.match(r.out, /Rule 10, no repeats/);
  assert.deepEqual(gate(feature('Export a lane'), { NOTES_FEED: path }), { code: 0, out: 'kind: feature\n' });
  assert.deepEqual(gate(feature('Export a board'), { NOTES_FEED: join(dir, 'none.json') }), { code: 0, out: 'kind: feature\n' }, 'no feed yet: nothing to repeat');
});

test('the note check refuses a note on a change only a developer feels; that feature says "No note:" and passes with nothing else', () => {
  for (const note of ['`GET /api/stats` gives totals of tickets and runs', 'A new API route lists every run', 'Read the runs from /api/runs',
    'The CLI prints each run on its own line', 'The result schema takes a title'])
    assert.match(noteGap(feature('List the runs', note)) ?? '', /Rule 11, felt by a user/, note);
  assert.equal(noteGap('Kind: feature\nNo note: a new API route; only a developer feels it'), null);
  assert.deepEqual(gate('Kind: feature\nNo note: a new API route; only a developer feels it'), { code: 0, out: 'kind: feature\n' });
  assert.match(noteGap('Kind: feature\nNo note: x\nNote: Read the runs from /api/runs\nMotion: a.gif'), /Rule/, 'a note given beside "No note" is still checked');
});

test('the engine writes the title, and "No note" for a developer-only feature, into the pull request it opens', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-2', source: 'local', job: 'build', title: 'Add a route' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/13'; } } });
  await code['github.pr.open']({ db, run: 'T-2#1', ticket: db.ticket('T-2'), step: {},
    outputs: { make: { status: 'done', result: 'r', prKind: 'feature', noNote: 'a new API route' } } });
  assert.match(body, /\nNo note: a new API route\n\nKind: feature$/);
  assert.equal(noteGap(body), null);
  assert.equal(parseResult('RESULT: {"status":"done","result":"r","prKind":"feature","title":"Export a board","note":"Export a board as CSV","motion":"a.gif"}').title, 'Export a board');
  assert.match(CONTRACT, /"title" \(2 to 6 words/);
  assert.match(CONTRACT, /"noNote"/);
});

test('a feature under an outcome names it on an "Outcome:" line, so the release holds its note; none under the fix outcome or with no outcome', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => (t += 5 * 60_000) }); // each pull request at its turn (src/pr-limit.mjs)
  for (const [id, parent] of [['OSS-10', null], ['OSS-11', 'OSS-10'], ['OSS-12', 'OSS-11'], ['OSS-20', null], ['OSS-21', 'OSS-20'], ['OSS-30', null]])
    db.upsertTicket({ id, source: 'local', job: 'build', title: id, ...(parent && { parent }) });
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/14'; } } }, { filing: { alarms: { under: 'OSS-20' } } });
  const make = { status: 'done', result: 'r', prKind: 'feature', title: 'Stop work at a card', note: 'Stop work at a card and every card after it', picture: '.github/notes/stop.svg', steps: [{ target: '.oc-card', text: 'See the card.' }] };
  const bodyOf = async id => { db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); await code['github.pr.open']({ db, run: `${id}#1`, ticket: db.ticket(id), step: {}, outputs: { make } }); return body; };
  assert.match(await bodyOf('OSS-12'), /\nOutcome: OSS-10\n\nKind: feature$/);
  assert.equal(noteGap(body), null);
  assert.doesNotMatch(await bodyOf('OSS-21'), /Outcome:/, 'the standing fix outcome never closes');
  assert.doesNotMatch(await bodyOf('OSS-30'), /Outcome:/, 'a ticket with no outcome');
});

// A control outside the app window (the menu bar) has no step to mark: "Steps: none, <where the control is>".
const OUTSIDE = place => `Title: Try again from the menu\nNote: Try again from the menu bar when a run stops\nPicture: .github/notes/export.svg\nSteps: none, ${place}\nKind: feature`;

test('a note with "Steps: none, in the menu bar" passes the gate check', () => {
  assert.equal(noteGap(OUTSIDE('in the menu bar')), null);
  assert.equal(gate(OUTSIDE('in the menu bar')).code, 0);
});

test('"Steps: none" with no place, a place the sentence does not name, and a missing Steps line are still refused', () => {
  assert.match(noteGap(OUTSIDE('').replace('Steps: none, \n', 'Steps: none\n')), /no walkthrough/);
  assert.match(noteGap(OUTSIDE('').replace('Steps: none, \n', 'Steps: none,\n')), /no walkthrough/);
  assert.match(noteGap(OUTSIDE('in the dock')), /does not say where/);
  assert.match(noteGap(OUTSIDE('in the menu bar').replace(/Steps:.*\n/, '')), /no walkthrough/);
  assert.equal(gate(OUTSIDE('in the dock')).code, 1);
});

test('after the send-backs are spent, a note that a cut mends but that still has no picture opens as a feature with no note', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-2', source: 'local', job: 'build', title: 'Add export' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  for (const n of [1, 2]) db.addEntry({ ticket: 'T-2', kind: 'instruction', key: `redo:T-2#1:build/pr:${n}`, body: { text: 'again' } });
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/13'; } } });
  await code['github.pr.open']({ db, run: 'T-2#1', key: 'T-2#1:build/pr', ticket: db.ticket('T-2'), step: { id: 'pr' },
    outputs: { make: { status: 'done', result: 'r', prKind: 'feature', title: 'Export a board', note: 'Export a board as CSV. It opens in any spreadsheet.' } } });
  assert.match(body, /\nNo note: /);
  assert.equal(noteGap(body), null, 'the gate takes it as a change only a developer feels');
});
