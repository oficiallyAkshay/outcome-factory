// Each look of a proof line follows its trigger (src/watch.mjs judgedRows and watchHold): a Clock line looks at its schedule, not that time plus the
// grace time, an Event line wakes on its event with no timer and no floor, and a paused engine starts no look and counts nothing late.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { lineState } from '../src/proof.mjs';
import { filed } from './fixtures/filed.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
// A Thursday, 12:00 UTC.
const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 10, 12);
const body = proof => `Goal\n\n## Done when\n- The sync stays clean [clean]\n  Proof: ${proof}`;
const wait = (extra = {}) => ({ status: 'done', result: 'watching', verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 60, value: '0 errors', method: 'read the report', ...extra }] });

function install(proof, answers) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const agent = { run: async () => (answers.length > 1 ? answers.shift() : answers[0]) };
  const adapters = { agent, tracker: { name: 'fake', create: async () => { throw new Error('a wait files nothing'); } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: body(proof) });
  filed(db, 'G');
  const reviews = () => db.runsOf('G').length;
  const pass = async (n = 4) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, c, reviews, pass };
}

test('a weekly Clock line gets its next look 7 days ahead, past the 1440-minute ceiling', async () => {
  const { db, c, reviews, pass } = install('Hold = 0; 2 weeks; weekly report; Clock weekly Thursday 12:00; Why: the report is made once a week', [wait()]);
  await pass();
  assert.equal(reviews(), 1);
  assert.equal(db.lines('G')[0].next, T0 + 7 * DAY);
  assert.equal(c.nextDue(), 7 * DAY - 2 * 60_000, 'the timer is armed for the schedule (less the two minutes a look may start early), not for the 60 minutes the review gave');
});

test('a daily Clock line looks at the next 09:00, not that time plus the grace', async () => {
  const { db, pass } = install('Hold = 0; 3 days; daily report; Clock daily 09:00; Why: the report is made once a day', [wait()]);
  await pass();
  assert.equal(db.lines('G')[0].next, T0 + 21 * 60 * MIN);
});

test('an Event line wakes on its named event and not on a timer', async () => {
  const { db, clock, c, reviews, pass } = install('Happen >= 1; 1 days; switch log; Event switch.ran', [wait()]);
  await pass();
  assert.equal(reviews(), 1);
  assert.equal(db.lines('G')[0].next, null, 'no next look on the clock');
  assert.deepEqual(JSON.parse(db.lines('G')[0].wake).events, ['switch.ran']);
  assert.equal(c.nextDue(), db.lines('G')[0].due - T0, 'the only timer is the look at the line\'s date');
  clock.now = T0 + 3 * DAY;
  db.addEvent({ key: 'other', source: 'hook', type: 'sync.done', ticket: 'G' });
  await pass();
  assert.equal(reviews(), 1, 'three days and another event start no look');
  db.addEvent({ key: 'ran', source: 'hook', type: 'switch.ran', ticket: 'G' });
  await pass(1);
  assert.equal(reviews(), 2, 'its named event starts the look');
});

test('an event 1 minute after the last look starts the review on that tick, with no wait for the 15-minute floor', async () => {
  const { db, clock, reviews, pass } = install('Happen >= 1; 1 days; switch log; Event switch.ran', [wait()]);
  await pass();
  clock.now = T0 + MIN;
  db.addEvent({ key: 'ran', source: 'hook', type: 'switch.ran', ticket: 'G' });
  await pass(1);
  assert.equal(reviews(), 2);
});

test('a paused engine starts no look and marks nothing late, then catches up from the dated readings after it resumes', async () => {
  const proof = 'Hold = 0; 3 days; daily report; Clock daily 12:00; Why: the report is made once a day';
  const readings = [1, 2, 3, 4].map(d => ({ value: 0, made: T0 + d * DAY, source: 'daily report' }));
  const { db, clock, c, reviews, pass } = install(proof, [wait(), wait({ readings })]);
  await pass();
  assert.equal(reviews(), 1);
  c.configure({ paused: true });
  clock.now = T0 + 5 * DAY;
  await pass();
  assert.equal(reviews(), 1, 'no look starts while paused');
  assert.equal(db.entries('G', 'question').length, 0, 'no missed-look alarm while paused');
  assert.equal(c.nextDue(), null, 'no look timer while paused');
  const spec = db.lines('G')[0].proof;
  assert.notEqual(lineState(spec, [], clock.now, { since: T0, paused: true }).state, 'late', 'the proof state is not late while paused');
  c.configure({ paused: false });
  await pass();
  assert.equal(reviews(), 2, 'the look runs once the engine resumes');
  assert.equal(db.entries('G', 'question').length, 0, 'the pause counts nothing late after the resume');
  assert.equal(db.checkIns('G', 1).length, 4);
  assert.equal(lineState(spec, db.checkIns('G', 1), clock.now, { since: T0 }).state, 'met', 'the dated readings of the pause count');
});

test('the look note names the next Clock look, and an Event line alone waits for its event, never a look at 1970', async () => {
  const two = `Goal\n\n## Done when\n- The sync stays clean [clean]\n  Proof: Hold = 0; 3 days; daily report; Clock daily 09:00; Why: the report is made once a day\n- The switch ran [switch]\n  Proof: Happen >= 1; 1 days; switch log; Event switch.ran`;
  const notes = db => db.entries('G').filter(e => e.kind === 'note' && /^Watching/.test(e.body.text)).map(e => e.body.text);
  const mixed = install('Hold = 0; 3 days; daily report; Clock daily 09:00; Why: the report is made once a day', [{ ...wait(), lines: [wait().lines[0], { ...wait().lines[0], line: 2 }] }]);
  mixed.db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: two });
  filed(mixed.db, 'G');
  await mixed.pass();
  assert.deepEqual(notes(mixed.db), [`Watching lines 1, 2: next look at ${new Date(T0 + 21 * 60 * MIN).toISOString()}.`]);
  const event = install('Happen >= 1; 1 days; switch log; Event switch.ran', [wait()]);
  await event.pass();
  assert.deepEqual(notes(event.db), ['Watching line 1: next look when its event comes.']);
});

// Live, 2026-12-18: the standing watcher is an open child that serves the line it is measured by, so the outcome waited for its
// open children and no look ever read its Clock line ("no reading since 19:33", 4 hours on).
test('a Clock line served by a child that never finishes still gets a look on its schedule', async () => {
  const two = `Goal\n\n## Done when\n- The watcher looks every 4 hours [looks]\n  Proof: Hold <= 4 hours; 7 days; watcher run log; Clock every 4 hours\n- Fixes ship [ships]`;
  const judged = [];
  const reading = () => ({ status: 'done', result: 'watching', verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 240, value: '3', method: 'read the log', readings: [{ value: 3, made: new Date(clock.now).toISOString(), source: 'watcher run log' }] }] });
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const agent = { run: async a => { judged.push(a.outputs.children?.find(x => x.kind === 'lines')?.judge ?? null); return reading(); } };
  const adapters = { agent, tracker: { name: 'fake', create: async () => { throw new Error('a look files nothing'); } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: two });
  db.upsertTicket({ id: 'W', source: 's', parent: 'G', intent: 'open', line: 1 }); // the watcher: open for as long as it watches
  db.upsertTicket({ id: 'G-s2', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'r', line: 2, title: 'Build line 2' }); // line 2's work is not done yet
  const pass = async (n = 4) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  await pass();
  assert.deepEqual(judged, [[1]], 'one look, of the Clock line only');
  assert.equal(db.checkIns('G', 1).length, 1, 'its reading is kept');
  assert.equal(db.lines('G')[0].next, T0 + 4 * 60 * MIN);
  assert.equal(c.nextDue(), 4 * 60 * MIN - 2 * MIN, 'the timer is armed for the next look');
  clock.now = T0 + 4 * 60 * MIN - 2 * MIN;
  await pass();
  assert.deepEqual(judged, [[1], [1]], 'the next look comes on the schedule, with the child still open');
  assert.equal(db.checkIns('G', 1).length, 2);
});
