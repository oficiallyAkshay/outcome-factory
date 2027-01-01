// A line with a proof is the proof check's, never a line review's. A run that still names one (the line took its proof after the
// run began) takes its state from the engine and never misses it; a line review with only such lines ends with no question.
import { askFailure } from '../src/failure.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason, finishedLines } from '../src/router.mjs';
import { settleUnneeded } from '../src/questions.mjs';
import { typedProof } from './fixtures/proof.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const BODY = '## Done when\n- first\n- second\n- third';
const WAIT_3 = { line: 3, result: 'wait', value: '2 of 5', method: 'count of rows', next: 60 };

// G has three lines: A (line 3) is done, B (line 1) and C (line 2) are open and never run (they have no job). `during` runs inside the review's agent.
function world(answer, during = () => {}) {
  const db = open(':memory:');
  const agent = { run: async a => { during(db); return answer(a); } };
  const adapters = { tracker: local({ db }), agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, intent: 'open', body: BODY });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', job: 'review', intent: 'closed', line: 3 });
  db.upsertTicket({ id: 'B', source: 's', parent: 'G', intent: 'open', line: 1 });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G', intent: 'open', line: 2 });
  return { db, c, apply: code['outcome.apply'] };
}
const sentBack = db => db.entries('G', 'instruction').filter(e => /Send the whole RESULT line again/.test(e.body.text ?? '')).length;

test('a line review that names a line with a proof ends with no failure and no question', async () => {
  // The line takes its proof while the review runs: the run still names it, as one did on 2026-12-22.
  const { db, c } = world(() => ({ status: 'done', result: 'line 3 waits', verdict: 'wait', lines: [WAIT_3] }), d => d.setTypedProof('G', 3, typedProof()));
  await c.tick(); await c.settle();
  assert.equal(sentBack(db), 0, 'not sent back');
  assert.equal(db.openQuestion('G'), null, 'the owner is not asked');
  const run = db.runsOf('G').at(-1);
  assert.equal(run.state, 'done');
  assert.equal(db.lines('G').find(l => l.line === 3).state, 'open', 'its state stays the engine\'s');
  assert.notEqual(db.ticket('G').stage, 'done', 'the outcome waits for the proof check');
});

test('a line without a proof that the line review leaves out is still sent back', async () => {
  const { db, apply } = world(() => ({}));
  db.setTypedProof('G', 3, typedProof());
  const outputs = { children: [{ kind: 'lines', judge: [2, 3] }], review: { status: 'done', result: 'r', verdict: 'wait', lines: [WAIT_3] } };
  await assert.rejects(apply({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs }), e => e.message === 'the line review did not judge line 2' && /judge only line 2,/.test(e.reask));
});

test('no line review starts for finished lines that all have a proof', () => {
  const { db } = world(() => ({}));
  assert.deepEqual(finishedLines(db, db.ticket('G')), [3], 'without a proof the finished line gets a line review');
  db.setTypedProof('G', 3, typedProof());
  assert.deepEqual(finishedLines(db, db.ticket('G')), []);
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'kids', 'the open child holds the outcome');
});

test('a review held on its question for a line that now has a proof goes on by itself', async () => {
  // The old refusal: line 3 left unjudged is sent back, then the owner is asked.
  const { db, c } = world(() => ({ status: 'done', result: 'r', verdict: 'wait', lines: [{ ...WAIT_3, line: 1 }] }));
  await c.tick(); await c.settle();
  await c.tick(); await c.settle();
  assert.equal(db.openQuestion('G'), null, 'a held failure asks no one');
  // The held failure used to be asked; it is now held with an alarm. A question of the old kind is recreated, to test what settles it.
  { const r = db.runsOf('G').find(x => x.state === 'waiting'), h = db.waitingStep(r.id); await askFailure(db, { ticket: 'G', run: r.id, sid: h.id, ...h.output.failure, class: 'owner' }); }
  assert.ok(db.openQuestion('G'), 'the owner was asked');
  assert.match(db.waitingStep(db.runsOf('G').at(-1).id).output.failure.error, /did not judge line 3/);
  assert.equal(settleUnneeded(db), 0, 'line 3 has no proof yet: the question stays');
  db.setTypedProof('G', 3, typedProof());
  assert.equal(settleUnneeded(db), 1);
  assert.equal(db.openQuestion('G'), null, 'the question is closed');
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.runsOf('G').find(r => r.state === 'waiting'), undefined, 'the run no longer waits');
  assert.equal(db.openQuestion('G'), null, 'nothing is asked again');
  assert.equal(settleUnneeded(db), 0, 'safe at every start');
});
