// The engine decides a proof line's state from its stored readings (src/proof.mjs lineState through src/proof-watch.mjs lineStates),
// never the review: the review's met, not met or wait on that line is ignored, and its value and method stay as the report. A line
// with no Proof row keeps the review's verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { judgedRows } from '../src/watch.mjs';
import { lineStates } from '../src/proof-watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { filed } from './fixtures/filed.mjs';

const DAY = 86_400_000, T0 = Date.UTC(2026, 11, 1, 9);
const iso = ms => new Date(ms).toISOString();

test('a review that says met on a proof line whose readings miss its rule leaves the line not met', () => {
  const db = open(':memory:', { now: () => T0 + 2 * DAY });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- The cache stays clean [clean]\n  Proof: Hold = 0; 3 days; daily report; Clock daily 09:00\n- The page is shown' });
  db.addCheckIns('G', 1, [{ value: 0, made: T0 }, { value: 2, made: T0 + DAY }]);
  const r = { lines: [{ line: 1, result: 'met', value: '2 errors', method: 'read the report' }, { line: 2, result: 'wait', next: 60, value: 'not yet', method: 'look' }] };
  const [one, two] = judgedRows(r, db.lines('G'), T0 + 2 * DAY, undefined, lineStates(db, 'G'));
  assert.notEqual(one.state, 'met', 'the readings decide, not the review');
  assert.equal(one.state, 'wait');
  assert.deepEqual([one.value, one.method], ['2 errors', 'read the report'], 'the value and method stay as the report');
  assert.equal(two.state, 'wait', 'a line with no Proof row keeps the review\'s verdict');
});

test('a review that says met on a line whose Proof row does not parse never makes it met: the line keeps its stored state', () => {
  const db = open(':memory:', { now: () => T0 + DAY });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- The cache stays clean [clean]\n  Proof: Keep = 0; 3 days; daily report; Clock daily 09:00\n- The page is shown' });
  assert.ok(db.lines('G')[0].proof.reason, 'the Proof row does not parse');
  const r = { lines: [{ line: 1, result: 'met', value: '0 errors', method: 'read the report' }, { line: 2, result: 'met', value: 'shown', evidence: 'e' }] };
  const [one, two] = judgedRows(r, db.lines('G'), T0 + DAY, undefined, lineStates(db, 'G'));
  assert.equal(one.state, 'wait', 'a line never judged waits, not met');
  assert.deepEqual([one.value, one.method], ['0 errors', 'read the report'], 'the value and method stay as the report');
  assert.equal(two.state, 'met', 'a line with no Proof row keeps the review\'s verdict');
  db.judgeLines('G', 'r1', [{ line: 1, state: 'wait', next: T0 + 2 * DAY, value: '0', method: 'm' }]);
  const [kept] = judgedRows(r, db.lines('G'), T0 + DAY, undefined, lineStates(db, 'G'));
  assert.equal(kept.state, 'wait', 'a stored wait stays wait');
  db.judgeLines('G', 'r2', [{ line: 1, state: 'not met', value: '1', method: 'm' }]);
  assert.equal(judgedRows(r, db.lines('G'), T0 + DAY, undefined, lineStates(db, 'G'))[0].state, 'not met', 'a stored not met stays not met');
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('a review that says wait on a proof line whose readings meet its rule leaves the line met; a line with no Proof row keeps its verdict', async () => {
  const db = open(':memory:', { now: () => T0 + DAY });
  const answer = { status: 'done', result: 'looked', verdict: 'wait', lines: [
    { line: 1, result: 'wait', next: 60, value: '16 merged', method: 'gh pr list', readings: [{ value: 16, made: iso(T0), source: 'GitHub' }] },
    { line: 2, result: 'met', value: 'shown', evidence: 'e' },
    { line: 3, result: 'wait', next: 60, value: 'not yet', method: 'look' }] };
  const adapters = { agent: { run: async () => answer }, tracker: { name: 'fake', create: async () => { throw new Error('nothing is filed'); } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- 15 README PRs are merged [fifteen]\n  Proof: Reach >= 15 merged PRs; 30 days; GitHub; Clock daily 09:00\n- The page is shown\n- The count is read' });
  filed(db, 'G');
  for (let i = 0; i < 4; i++) { await c.tick(); await c.settle(); }
  const lines = db.lines('G');
  assert.deepEqual(lines.map(l => l.state), ['met', 'met', 'wait']);
  assert.equal(lines[0].value, '16 merged');
  assert.equal(lines[0].mark.state, 'met');
  assert.equal(db.runsOf('G').length, 1, 'a review whose lines the engine found met runs once, not again on each tick');
});
