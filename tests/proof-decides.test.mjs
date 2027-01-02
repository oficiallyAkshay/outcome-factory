// The engine decides a proof line's state from its stored check-ins (src/proof-typed.mjs proofState through src/proof-watch.mjs
// lineStates), never the review: the review's met, not met or wait on that line is ignored, and so are its value and method. A line
// with no proof (old data) keeps the review's verdict in judgedRows; a new line gets its own proof, which the review never judges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { judgedRows } from '../src/watch.mjs';
import { lineStates, proveLines } from '../src/proof-watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { filed } from './fixtures/filed.mjs';
import { isOwnProof } from '../src/line-proof.mjs';

const DAY = 86_400_000, T0 = Date.UTC(2026, 11, 1, 9);
const CLEAN = { target: { comparison: '=', number: 0, unit: 'count' }, window: { count: 3, unit: 'days', reason: 'the cache must stay clean' }, trigger: { type: 'clock', at: '09:00' }, source: { type: 'web-page', url: 'https://example.com/report', read: 'errors', select: 'field:count' }, readOn: 'anywhere' };
const MERGED = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'clock', at: '09:00' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests', select: 'field:count' }, readOn: 'anywhere' };

test('a review that says met on a proof line whose readings miss its rule leaves the line not met', () => {
  const db = open(':memory:', { now: () => T0 + 2 * DAY });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- The cache stays clean [clean]\n- The page is shown' });
  db.setTypedProof('G', 1, CLEAN);
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 2, made: T0 + DAY }]);
  const r = { lines: [{ line: 1, result: 'met', value: '2 errors', method: 'read the report' }, { line: 2, result: 'wait', next: 60, value: 'not yet', method: 'look' }] };
  const [one, two] = judgedRows(r, db.lines('G'), T0 + 2 * DAY, undefined, lineStates(db, 'G'));
  assert.notEqual(one.state, 'met', 'the readings decide, not the review');
  assert.equal(one.state, 'wait');
  assert.deepEqual([one.value, one.method], [null, null], 'the review\'s value and method are dropped');
  assert.equal(two.state, 'wait', 'a line with no proof keeps the review\'s verdict');
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('a review that says wait on a proof line whose check-ins meet its target leaves the line met; a new line\'s own proof decides it too', async () => {
  const clock = { now: T0 }, db = open(':memory:', { now: () => clock.now });
  const answer = { status: 'done', result: 'looked', verdict: 'wait', lines: [
    { line: 1, result: 'wait', next: 60, value: '16 merged', method: 'gh pr list' },
    { line: 2, result: 'met', value: 'shown', evidence: 'e' },
    { line: 3, result: 'wait', next: 60, value: 'not yet', method: 'look' }] };
  const adapters = { agent: { run: async () => answer }, tracker: { name: 'fake', create: async () => { throw new Error('nothing is filed'); } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- 15 README PRs are merged [fifteen]\n- The page is shown [page]\n- The count is read [count]' });
  db.setTypedProof('G', 1, MERGED);
  filed(db, 'G');
  await proveLines(db, 'G'); // the build tickets were done at T0, before the reading, so the gate is open
  clock.now = T0 + DAY;
  db.addCheckIns('G', 1, [{ value: 16, made: T0 + DAY, source: 'GitHub' }]);
  // Lines 2 and 3 were written with no proof, so each has its own judged proof (src/line-proof.mjs), which its proof check read as met.
  for (const line of [2, 3]) db.addCheckIns('G', line, [{ value: true, made: T0 + DAY, source: 'proof check' }]);
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); }
  const lines = db.lines('G');
  // The review's wait on lines 1 and 3 is ignored: each line's own readings decide it.
  assert.deepEqual(lines.slice(1).map(l => isOwnProof(l.proof)), [true, true]);
  assert.deepEqual(lines.map(l => l.state), ['met', 'met', 'met']);
  assert.equal(lines[0].mark.state, 'met');
  assert.equal(db.runsOf('G').length, 1, 'a review whose lines the engine found met runs once, not again on each tick');
});
