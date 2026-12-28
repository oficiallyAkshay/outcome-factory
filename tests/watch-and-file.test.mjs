// Watch and file: a watcher names its fix outcome. Each new finding of a look is one question (Fix it or Skip) on a small question
// ticket under that fix outcome; a Fix it files one fix ticket there, linked to the finding by its fingerprint. The watcher keeps its
// next look, the fix outcome stays open while the watcher watches, and Stop watching closes the open finding questions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { holdReason } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { FIX_IT, SKIP, WATCH_STOP } from '../src/watch.mjs';
import { answer } from '../src/questions.mjs';
import { OWED_INTENT } from '../src/stage.mjs';
import { filed, isSession } from './fixtures/filed.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 12, 12);
const BODY = lines => `Goal\n\n## Done when\n${lines.map(l => `- ${l}`).join('\n')}`;
const finding = (fingerprint, measure) => ({ fingerprint, measure, title: `Finding ${fingerprint}`, detail: `seen ${measure} times`, state: '1.4.0' });
const LOOK = { status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F',
  lines: [{ line: 1, result: 'wait', next: 240, value: '3 errors a day', method: 'error events per day' }],
  seen: [finding('crash-a', 3), finding('crash-b', 2), finding('crash-c', 1)] };

// A watcher W and its fix outcome F. W's first look runs through the review's own apply step; the controller drives the rest.
async function install() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  let n = 0;
  const made = [];
  const tracker = { name: 'fake', create: async ({ title, body, parent, blockers, job, kind }) => {
    const t = { id: `N-${++n}`, title, body, parent, blockers: blockers ?? [], job: job ?? 'build', ...(kind ? { kind } : {}) };
    made.push(t);
    return t;
  } };
  const looks = [];
  const agent = { run: async ({ ticket }) => {
    if (ticket.id === 'W') { looks.push(clock.now); return LOOK; }
    if (ticket.id === 'F') return { status: 'done', result: 'met', verdict: 'met', lines: [{ line: 1, result: 'met' }] };
    return { status: 'done', result: 'fixed' };
  } };
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', title: 'Watch the errors', body: BODY(['No crash is seen within 30 days']) });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched crashes', body: BODY(['Each crash the owner picks is fixed']) });
  filed(db, 'W'); filed(db, 'F');
  await code['outcome.apply']({ db, run: 'W#1', ticket: db.ticket('W'), step: {}, outputs: { review: LOOK } });
  const pass = async (k = 4) => { for (let i = 0; i < k; i++) { await c.tick(); await c.settle(); } };
  const asks = () => db.children('F').filter(t => t.kind === 'gate');
  const fixes = () => db.children('F').filter(t => t.kind !== 'gate' && !isSession(t));
  return { db, clock, made, looks, pass, asks, fixes };
}

test('a look with 3 new findings raises 3 questions, and 2 Fix it answers file 2 tickets under the named fix outcome, each linked to its finding', async () => {
  const { db, pass, asks, fixes } = await install();
  const qs = asks();
  assert.equal(qs.length, 3, 'one question ticket for each new finding, under the fix outcome');
  for (const q of qs) assert.deepEqual(db.openQuestion(q.id)?.body.choices.map(x => x.label), [FIX_IT, SKIP]);
  assert.deepEqual(db.findings('W').map(f => f.state), ['asked', 'asked', 'asked']);
  assert.deepEqual(fixes(), [], 'nothing is filed before an answer');
  const of = fp => qs.find(q => q.body.includes(fp)).id;
  answer(db, of('crash-a'), { round: 1, choice: FIX_IT });
  answer(db, of('crash-b'), { round: 1, choice: FIX_IT });
  answer(db, of('crash-c'), { round: 1, choice: SKIP });
  await pass(2);
  const filed = fixes();
  assert.equal(filed.length, 2, 'two Fix it answers file two fix tickets');
  const byFp = Object.fromEntries(db.findings('W').map(f => [f.fingerprint, f]));
  for (const fp of ['crash-a', 'crash-b']) {
    const t = filed.find(x => x.id === byFp[fp].fix);
    assert.ok(t, `the finding ${fp} names its fix ticket`);
    assert.equal(t.parent, 'F');
    assert.match(t.body, new RegExp(`Finding: ${fp}`), 'the fix ticket carries the fingerprint');
    assert.equal(byFp[fp].state, 'fixing');
  }
  assert.equal(byFp['crash-c'].state, 'skipped');
  assert.equal(byFp['crash-c'].fix, null);
  assert.deepEqual(qs.map(q => db.openQuestion(q.id)), [null, null, null]);
  assert.deepEqual(qs.map(q => db.kv(`${OWED_INTENT}${q.id}`)), ['closed', 'closed', 'closed'], 'each answered question ticket closes in the tracker');
});

test('the watcher keeps its next look and is not blocked by the fix tickets', async () => {
  const { db, clock, looks, pass, asks, fixes } = await install();
  for (const q of asks()) answer(db, q.id, { round: 1, choice: FIX_IT });
  await pass(2);
  assert.equal(fixes().length, 3);
  assert.equal(db.lines('W')[0].next, T0 + 240 * MIN, 'the next look is kept');
  assert.equal(holdReason(db, db.ticket('W'))?.code, 'watch', 'it waits for its look, not for the fix tickets');
  assert.deepEqual(db.ticket('W').blockers ?? [], []);
  assert.deepEqual(db.children('W').filter(t => !isSession(t)), []);
  clock.now = T0 + 240 * MIN;
  await pass(2);
  assert.equal(looks.length, 1, 'the next look runs on time');
});

test('the fix outcome stays open when its tickets finish while the watcher watches, and closes after Stop watching', async () => {
  const { db, clock, pass, asks, fixes } = await install();
  for (const q of asks()) answer(db, q.id, { round: 1, choice: FIX_IT });
  await pass(2);
  for (const t of fixes()) db.upsertTicket({ id: t.id, source: t.source, intent: 'closed' });
  await pass();
  assert.notEqual(db.ticket('F').stage, 'done', 'all its tickets are done, but the watcher watches');
  assert.equal(holdReason(db, db.ticket('F'))?.code, 'fixes');
  assert.equal(db.runsOf('F').length, 0, 'no review closes it');
  // The look at the line's date asks Watch 30 more days or Stop watching, as before.
  clock.now = T0 + 30 * DAY;
  await pass();
  const q = db.openQuestion('W');
  assert.deepEqual(q?.body.watch, [1]);
  answer(db, 'W', { round: q.round, choice: WATCH_STOP });
  await pass(6);
  assert.equal(db.ticket('F').stage, 'done', 'after Stop watching the fix outcome closes, its tickets done');
});

test('Stop watching closes the open finding questions', async () => {
  const { db, clock, pass, asks } = await install();
  assert.equal(asks().filter(q => db.openQuestion(q.id)).length, 3);
  clock.now = T0 + 30 * DAY;
  await pass();
  answer(db, 'W', { round: db.openQuestion('W').round, choice: WATCH_STOP });
  await pass(2);
  assert.deepEqual(asks().map(q => db.openQuestion(q.id)), [null, null, null], 'no finding question is left open');
  for (const q of asks()) assert.ok(['cancelled', 'closed'].includes(db.kv(`${OWED_INTENT}${q.id}`)), 'each question ticket leaves the board');
  assert.equal(asks().filter(q => db.entries(q.id, 'note').some(e => e.key.startsWith(`settled:${q.id}:`))).length, 3, 'each question is closed with no answer needed');
  assert.deepEqual(db.findings('W').map(f => f.state), ['dropped', 'dropped', 'dropped']);
});
