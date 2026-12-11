// A pull request marked feature carries its note: one line, plus a motion of the change working, or a still with the
// reason the motion failed. The gate check fails a feature without it; a fix needs nothing. The release reads it by pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { parseResult, CONTRACT } from '../adapters/agent/result.mjs';
import { noteOf, noteGap } from '../scripts/pr-kind.mjs';

const read = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const gate = body => {
  try { return { code: 0, out: execFileSync('node', ['scripts/pr-kind.mjs'], { cwd: new URL('..', import.meta.url), env: { ...process.env, PR_BODY: body }, encoding: 'utf8', stdio: 'pipe' }) }; }
  catch (e) { return { code: e.status, out: String(e.stderr) }; }
};

test('the note is read from the description: one line, its motion, or its still and the reason the motion failed', () => {
  assert.deepEqual(noteOf('Closes T-1\n\nNote: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature'),
    { note: 'Export a board as CSV', motion: '.github/notes/export.gif', still: null, reason: null });
  assert.deepEqual(noteOf('Note: Export\r\nStill: https://example.com/a.png\r\nMotion failed: no display on the build machine\r\n'),
    { note: 'Export', motion: null, still: 'https://example.com/a.png', reason: 'no display on the build machine' });
  assert.deepEqual(noteOf('nothing here'), { note: null, motion: null, still: null, reason: null });
});

test('a feature with no note, or with a note but no motion and no still with a reason, fails the gate check', () => {
  const cases = {
    'no note': 'Closes T-1\n\nKind: feature',
    'note, nothing else': 'Note: Export a board as CSV\nKind: feature',
    'motion, no note': 'Motion: .github/notes/export.gif\nKind: feature',
    'still with no reason': 'Note: Export a board as CSV\nStill: .github/notes/export.png\nKind: feature',
    'reason with no still': 'Note: Export a board as CSV\nMotion failed: no display\nKind: feature',
    'motion that is a picture': 'Note: Export a board as CSV\nMotion: .github/notes/export.png\nKind: feature',
    'still that is a text file': 'Note: Export\nStill: notes.txt\nMotion failed: no display\nKind: feature',
    'two notes': 'Note: one\nNote: two\nMotion: a.gif\nKind: feature',
    'the template left as it is': read('.github/pull_request_template.md').replace('Kind: fix\n', ''),
  };
  for (const [name, body] of Object.entries(cases)) {
    assert.ok(noteGap(body), `${name}: a gap is named`);
    const r = gate(body);
    assert.equal(r.code, 1, `${name}: the gate check fails`);
    assert.match(r.out, /feature/, name);
  }
});

test('a feature with its note and motion, or its note, still and reason, passes', () => {
  for (const body of ['Note: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature',
    'Note: Export a board as CSV\nMotion: https://github.com/o/r/assets/1/export.mp4\nKind: feature',
    'Note: Export a board as CSV\nStill: .github/notes/export.png\nMotion failed: the recorder has no display on the build machine\nKind: feature',
    read('.github/pull_request_template.md').replace('Kind: fix\n', '') + '\nNote: Export a board as CSV\nMotion: .github/notes/export.gif\n']) {
    assert.equal(noteGap(body), null, body);
    assert.deepEqual(gate(body), { code: 0, out: 'kind: feature\n' });
  }
});

test('a fix passes with no note', () => {
  assert.equal(noteGap('Closes T-1\n\nKind: fix'), null);
  assert.deepEqual(gate('Closes T-1\n\nKind: fix'), { code: 0, out: 'kind: fix\n' });
});

test('the build result carries the note and the engine writes it into the feature pull request it opens', async () => {
  const r = parseResult('RESULT: {"status":"done","result":"r","prKind":"feature","note":"Export a board as CSV","still":".github/notes/x.png","motionFailed":"no display"}');
  assert.equal(r.note, 'Export a board as CSV');
  assert.equal(r.motionFailed, 'no display');
  assert.match(CONTRACT, /"note"/);
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build', title: 'Add export' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/12'; } } });
  await code['github.pr.open']({ db, run: 'T-1#1', ticket: db.ticket('T-1'), step: {},
    outputs: { make: { status: 'done', result: 'r', prKind: 'feature', note: 'Export a board as CSV', motion: '.github/notes/export.gif' } } });
  assert.match(body, /\nNote: Export a board as CSV\nMotion: \.github\/notes\/export\.gif\n/);
  assert.equal(noteGap(body), null, 'the pull request the engine opens passes the gate check');
});

test('the build runbook tells the agent to write the note and capture the motion when it marks a pull request feature', () => {
  const build = read('template/index/build.md');
  assert.match(build, /"note"/);
  assert.match(build, /motion/i);
  assert.match(build, /"motionFailed"/);
  assert.match(build, /\.github\/notes\//);
});

test('a note that breaks the plain-writing guide fails the gate check, naming the rule it breaks', async () => {
  const { noteFaults } = await import('../scripts/plain-note.mjs');
  const body = note => `Note: ${note}\nMotion: .github/notes/export.gif\nKind: feature`;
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
  assert.deepEqual(gate('Note: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature'), { code: 0, out: 'kind: feature\n' });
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
  assert.match(review, /motion must show that change/);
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
  const r = gate('Note: Improves your workflow.\nMotion: .github/notes/export.gif\nKind: feature');
  assert.equal(r.code, 1);
  assert.match(r.out, /Rule 7, says what changes/);
  assert.deepEqual(gate('Note: Export a board as CSV\nMotion: .github/notes/export.gif\nKind: feature'), { code: 0, out: 'kind: feature\n' });
  assert.match(read('docs/plain-writing.md'), /\*\*Says what changes\*\*/);
});
