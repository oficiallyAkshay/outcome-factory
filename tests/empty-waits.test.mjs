// An empty "waits" in a review line (an empty list, null or empty text) reads as not given: nothing is refused for it. A line not met
// with no ticket and no real "waits" is still sent back. A review held on its question for an empty "waits" goes on at the update.
import { askFailure } from '../src/failure.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { shapeFaults, withoutEmpty, watchHold } from '../src/watch.mjs';
import { settleUnneeded } from '../src/questions.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const BODY = '## Done when\n- first\n- second';
const WAIT = n => ({ line: n, result: 'wait', next: 60, value: '2 of 5', method: 'count of rows', waits: [] });

// `old`: an outcome from before lines got their own proof (src/line-proof.mjs), so a review judges its lines. Such a line holds a new
// review (src/legacy-hold.mjs); `started` opens the review run first, as one open when the hold came, which goes on.
function world(answer, served = [1, 2], { old = false, started = false } = {}) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: async a => answer(a) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY, ...(old && { created: 0 }) });
  for (const n of served) db.upsertTicket({ id: `K${n}`, source: 's', parent: 'G', intent: 'closed', line: n });
  if (started) db.startRun({ id: 'G#1', ticket: 'G', job: 'review', lane: 'l', ttl: -1, runbook: REVIEW });
  return { db, c };
}

test('the two live lines (wait, next, value, method, empty waits) have no fault', () => {
  assert.deepEqual(shapeFaults({ verdict: 'wait', lines: [WAIT(1), WAIT(2)] }, 2), []);
});

test('an empty list, null and empty text for "waits" read as not given', () => {
  for (const waits of [[], null, '', '  ']) assert.deepEqual(shapeFaults({ lines: [{ line: 1, result: 'wait', next: 5, value: 1, method: 'm', waits }] }, 2), [], JSON.stringify(waits));
  assert.deepEqual(withoutEmpty({ line: 1, waits: [], afterRow: '', addProof: null, wakeOn: null, value: 0 }), { line: 1, value: 0 });
});

test('a "waits" that names nothing real is still refused', () => {
  assert.match(shapeFaults({ lines: [{ line: 1, result: 'not met', waits: [1] }] }, 2)[0], /has "waits" \[1\]/);
});

test('a review with two such lines waits until its next look and asks nobody', async () => {
  const { db, c } = world(() => ({ status: 'done', result: 'both wait', verdict: 'wait', lines: [WAIT(1), WAIT(2)] }), [1, 2], { old: true, started: true });
  await c.tick(); await c.settle();
  assert.equal(db.openQuestion('G'), null, 'the owner is not asked');
  assert.deepEqual(db.lines('G').map(l => l.state), ['wait', 'wait']);
  assert.ok(watchHold(db, 'G', db.lines('G')), 'the review waits for its next look');
});

test('a line not met with no ticket and an empty "waits" is sent back', async () => {
  const { db } = world(() => ({}), [1, 2], { old: true });
  const { code } = builtins({ tracker: local({ db }) });
  const review = { status: 'done', result: 'not met', verdict: 'more', tickets: [{ title: 'Fix the second line', body: 'Make the second line hold.', line: 2 }],
    lines: [{ line: 1, result: 'not met', waits: [] }, { line: 2, result: 'not met', waits: [] }] };
  await assert.rejects(code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { children: db.children('G').map(k => ({ id: k.id })), review } }),
    e => /line 1 is not met with no ticket and no reason/.test(e.message));
});

test('a review held on its question for an empty "waits" is closed at the update and goes on', async () => {
  // A wait with no "next" is refused until the owner is asked; the held failure then reads as the old empty-waits refusal.
  const { db, c } = world(() => ({ status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, result: 'wait' }, { line: 2, result: 'wait' }] }), [1, 2], { old: true, started: true });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.openQuestion('G'), null, 'a held failure asks no one');
  // The held failure used to be asked; it is now held with an alarm. A question of the old kind is recreated, to test what settles it.
  { const r = db.runsOf('G').find(x => x.state === 'waiting'), h = db.waitingStep(r.id); await askFailure(db, { ticket: 'G', run: r.id, sid: h.id, ...h.output.failure, class: 'owner' }); }
  assert.ok(db.openQuestion('G'), 'the owner was asked');
  assert.equal(settleUnneeded(db), 0, 'another fault keeps its question');
  const run = db.runsOf('G').find(r => r.state === 'waiting'), held = db.waitingStep(run.id);
  db.setStep(run.id, held.id, 'waiting', { ...held.output, failure: { ...held.output.failure, error: 'the review\'s answer has the wrong shape: line entry 1 (line 1) has "waits" []: give the numbers of the other lines it waits on, or "owner"' } });
  assert.equal(settleUnneeded(db), 1);
  assert.equal(db.openQuestion('G'), null, 'the question is closed');
  assert.equal(settleUnneeded(db), 0, 'safe at every start');
});
