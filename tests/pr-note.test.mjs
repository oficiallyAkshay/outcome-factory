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
