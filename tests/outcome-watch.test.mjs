// The outcome watch: a review may answer a Done-when line with wait. The run files no work and ends; the router holds the outcome,
// with no slot and no agent, until its next look, a wake event (under the floor and the day's cap) or its date.
// One loop: a new line gets its own proof (src/line-proof.mjs), so the review never measures it: its entry keeps only `look`, the
// minutes to the review's own next look (src/watch.mjs lookClock), and the proof check reads the line. The review's own measure of a
// line (next, value, method, wakeOn) is left for old lines with no proof (created: 0 below), which only a run already open applies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { holdReason, plan, workingRuns } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { watchHold, lookKey, WATCH_MORE, WATCH_STOP } from '../src/watch.mjs';
import { dueOf } from '../src/due.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { answer } from '../src/questions.mjs';
import { filed, isSession } from './fixtures/filed.mjs';
import { GAP_WAIT } from '../src/gap-lines.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const MIN = 60_000, DAY = 86_400_000, T0 = Date.UTC(2026, 11, 10, 12);
const BODY = lines => `Goal\n\n## Done when\n${lines.map(l => `- ${l}`).join('\n')}`;

function fakeTracker() {
  let n = 0;
  const made = [];
  return { made, name: 'fake', create: async ({ title, body, parent, blockers }) => {
    const t = { id: `N-${++n}`, title, body, parent, blockers, job: 'build', outcome: parent };
    made.push(t);
    return t;
  } };
}

// An install on a clock the test moves: the review agent gives the answers in order, then repeats the last one.
function install(answers, { lines = ['Outcome G-7 meets all its lines'] } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const seen = [];
  const agent = { run: async ({ outputs }) => { seen.push(outputs); return answers.length > 1 ? answers.shift() : answers[0]; } };
  const tracker = fakeTracker();
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: BODY(lines) });
  filed(db, 'G');
  const reviews = () => db.runsOf('G').length;
  const pass = async (n = 4) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  return { db, clock, c, tracker, seen, reviews, pass };
}

// A review's wait on a line with its own proof: only its look clock is kept.
const wait = (look, extra = {}) => ({ status: 'done', result: 'watching', verdict: 'wait', lines: [{ line: 1, result: 'wait', look, ...extra }] });

test('a review answering wait files no work, ends its run and leaves the outcome held with no slot', async () => {
  const { db, tracker, reviews, pass } = install([wait(240)]);
  await pass();
  assert.equal(reviews(), 1);
  const run = db.runsOf('G')[0];
  assert.equal(run.state, 'done', 'the run ended');
  assert.deepEqual(tracker.made, [], 'a wait files no work, not even fallback work');
  assert.deepEqual(db.children('G').filter(k => !isSession(k)), []);
  assert.equal(db.lines('G')[0].state, 'wait', 'the line waits for its own proof');
  assert.equal(db.lines('G')[0].method, null, 'the review measures no line with a proof');
  assert.equal(db.lines('G')[0].next, T0 + 240 * MIN, 'the review keeps its own look clock');
  const hold = holdReason(db, db.ticket('G'));
  assert.equal(hold?.code, 'watch', 'the router holds the outcome');
  assert.equal(workingRuns(db).length, 0, 'it holds no slot');
  assert.deepEqual(plan(db, layoutOf(LANES, 2, [])), [], 'the planner picks nothing');
  assert.equal(db.entries('G', 'made').length, 0, 'a wait round writes no work, so it never counts toward the review-round cap');
});

test('the router starts the next review two minutes before the next look, and no earlier', async () => {
  const { clock, reviews, pass } = install([wait(60)]);
  await pass();
  assert.equal(reviews(), 1);
  // The line's work is done, so the review first looks at the finished line once (src/gap-lines.mjs), GAP_WAIT after its close.
  clock.now = T0 + GAP_WAIT;
  await pass();
  assert.equal(reviews(), 2, 'the look at the finished line');
  clock.now = T0 + 58 * MIN - 1;
  await pass();
  assert.equal(reviews(), 2, 'before the next look nothing runs');
  clock.now = T0 + 58 * MIN;
  await pass(1);
  assert.equal(reviews(), 3, 'at the next look the review runs again');
});

test('the controller arms its timer for the next look', async () => {
  const { c, clock, pass } = install([wait(60)]);
  await pass();
  clock.now = T0 + GAP_WAIT;
  await pass(); // the look at the finished line
  clock.now = T0 + 40 * MIN;
  assert.equal(c.nextDue(), 18 * MIN, 'two minutes before the next look');
});

// A review's wake event is its own measure of a line, so only an old line with no proof has one (a proof wakes its proof check).
test('a wake event starts the next look early, but not under the 15-minute floor or past 12 looks a day', () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', created: 0, body: BODY(['Outcome G-7 meets all its lines']) });
  db.judgeLines('G', 'G#1', [{ line: 1, state: 'wait', value: 'v', method: 'm', next: T0 + 1440 * MIN, wake: JSON.stringify({ events: ['ticket.upsert'], ticket: 'G-7' }), at: T0 }]);
  db.addEntry({ ticket: 'G', kind: 'note', key: lookKey('G', 'G#1'), body: { text: 'look' } });
  const lines = () => db.lines('G');
  clock.now = T0 + 5 * MIN;
  db.addEvent({ key: 'e1', source: 'linear', type: 'ticket.upsert', ticket: 'G-7' });
  assert.ok(watchHold(db, 'G', lines(), clock.now)?.until > clock.now, 'an event under the floor is ignored');
  assert.equal(watchHold(db, 'G', lines(), T0 + 15 * MIN), null, 'once the floor has passed, the event wakes it');
  // The cap: 12 looks in the last day hold any wake until the oldest of them is a day old.
  clock.now = T0 + 15 * MIN;
  for (let i = 0; i < 12; i++) db.addEntry({ ticket: 'G', kind: 'note', key: lookKey('G', `G#x${i}`), body: { text: 'look' } });
  clock.now += 20 * MIN;
  db.addEvent({ key: 'e2', source: 'linear', type: 'ticket.upsert', ticket: 'G-7' });
  const held = watchHold(db, 'G', lines());
  assert.ok(held?.until > clock.now, 'past 12 looks a day the event is ignored');
  assert.equal(watchHold(db, 'G', lines(), held.until), null, 'it wakes once a look leaves the day');
});

test('a wrong answer shape is sent back once, and the second miss holds the step and asks no one', async () => {
  // An entry for a line with a proof is left out before the check, so the wrong shape here is the review's own "gapNext".
  const bad = { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, result: 'wait', look: 60 }], gapNext: 'soon' };
  const { db, seen, tracker, pass } = install([bad]);
  await pass(6);
  const sent = db.entries('G', 'instruction').filter(e => e.key.startsWith('redo:'));
  assert.equal(sent.length, 1, 'sent back once');
  assert.match(sent[0].body.text, /"gapNext" is not a list/);
  assert.equal(seen.length, 2, 'the review ran twice');
  assert.equal(db.openQuestion('G'), null, 'the second miss asks no one');
  assert.equal(db.alarms().filter(a => a.key.startsWith('engine:stuck:G:')).length, 1, 'one alarm holds it');
  assert.deepEqual(tracker.made, []);
});

test('a wait with no next look, value or method, or with no line at wait, is a wrong shape', async () => {
  const db = open();
  const { code } = builtins({ tracker: fakeTracker() });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body: BODY(['a']) }); // old data: a line with no proof
  const apply = review => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  await assert.rejects(apply({ verdict: 'wait', lines: [{ line: 1, result: 'wait' }] }), e => /no "next"/.test(e.reask) && /no "value"/.test(e.reask) && /no "method"/.test(e.reask));
  await assert.rejects(apply({ verdict: 'wait', lines: [{ line: 1, result: 'met' }] }), e => /no line has "result": "wait"/.test(e.reask));
  await assert.rejects(apply({ verdict: 'wait', lines: [{ line: 1, result: 'wait', next: 5, value: 'v', method: 'm', wakeOn: ['x'] }] }), e => /wakeOn/.test(e.reask));
  assert.equal(db.lines('G')[0].state, 'open', 'a refused shape writes no line');
});

test('the result contract keeps the new line fields and the verdict wait', () => {
  const r = parseResult('RESULT: {"status":"done","result":"r","verdict":"wait","lines":[{"line":1,"result":"wait","next":30,"value":"4.4 min","method":"m","wakeOn":{"events":["ticket.upsert"]}}]}');
  assert.equal(r.verdict, 'wait');
  assert.deepEqual(r.lines[0], { line: 1, result: 'wait', next: 30, value: '4.4 min', method: 'm', wakeOn: { events: ['ticket.upsert'] } });
});

test('a line stores the date in its own words, else none, and keeps it when it moves', () => {
  assert.equal(dueOf('Ship it by 2027-01-15', T0), Date.UTC(2027, 0, 15, 23, 59, 59, 999));
  assert.equal(dueOf('Ten users within 10 days', T0), T0 + 10 * DAY);
  assert.equal(dueOf('Ten users within 3 weeks', T0), T0 + 21 * DAY);
  assert.equal(dueOf('Ten users', T0), null);
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY(['A by 2027-01-15', 'B within 2 weeks', 'C within 30 days']) });
  assert.deepEqual(db.lines('G').map(l => l.due), [Date.UTC(2027, 0, 15, 23, 59, 59, 999), T0 + 14 * DAY, T0 + 30 * DAY]);
  db.judgeLines('G', 'G#1', [{ line: 3, state: 'wait', next: T0 + MIN, value: 'v', method: 'm', wake: null }]);
  clock.now = T0 + DAY;
  db.upsertTicket({ id: 'G', source: 's', body: BODY(['New first within 30 days', 'A by 2027-01-15', 'B within 2 weeks', 'C within 30 days']) });
  const [fresh, , , c] = db.lines('G');
  assert.equal(fresh.due, T0 + DAY + 30 * DAY, 'a new line is dated from the day it was stored');
  assert.deepEqual([c.state, c.method, c.next, c.due], ['wait', 'm', T0 + MIN, T0 + 30 * DAY], 'a moved line keeps its watch');
});

test('the look at the date asks the owner once for the outcome; Watch 30 more days moves the date, Stop watching sets the lines not met', async () => {
  const two = { status: 'done', result: 'r', verdict: 'wait', lines: [1, 2].map(line => ({ line, result: 'wait', look: 1440 })) };
  const { db, clock, reviews, pass } = install([two], { lines: ['A within 2 days', 'B within 2 days'] });
  await pass();
  assert.equal(db.lines('G')[0].next, T0 + 1440 * MIN);
  clock.now = T0 + GAP_WAIT;
  await pass();
  assert.equal(reviews(), 2, 'the look at the finished lines (src/gap-lines.mjs)');
  clock.now = T0 + DAY;
  await pass();
  assert.equal(reviews(), 3, 'the look a day later');
  assert.equal(db.lines('G')[0].next, T0 + 2 * DAY, 'its next look is never moved past the date');
  assert.equal(db.entries('G', 'question').length, 0);
  clock.now = T0 + 2 * DAY;
  await pass();
  assert.equal(reviews(), 4, 'the look at the date');
  const qs = db.entries('G', 'question');
  assert.equal(qs.length, 1, 'one question for the outcome, not one per line');
  assert.deepEqual(qs[0].body.watch, [1, 2]);
  assert.deepEqual(qs[0].body.choices.map(c => c.label), [WATCH_MORE, WATCH_STOP]);
  await pass();
  assert.equal(reviews(), 4, 'nothing runs while the question is open');
  answer(db, 'G', { round: 1, choice: WATCH_MORE });
  await pass(1);
  assert.equal(reviews(), 5, 'the answer lifts the hold');
  assert.equal(db.lines('G')[0].due, clock.now + 30 * DAY, 'the date moved 30 days');
  assert.equal(db.entries('G', 'question').length, 1, 'it does not ask again');
  // At the next date he stops watching: the lines read not met and cannot wait again.
  clock.now += 30 * DAY;
  await pass();
  assert.equal(db.entries('G', 'question').length, 2);
  answer(db, 'G', { round: 2, choice: WATCH_STOP });
  await pass(1);
  assert.deepEqual(db.lines('G').map(l => [l.state, l.due, l.stopped]), [['not met', null, 1], ['not met', null, 1]]);
});

// The owner's three cases, with the values measured live on 2026-12-10 (re-measured in this build's proof). One loop: the line's own
// proof judges it, so a review that measured 30 of 30 and said met closes nothing; the watch cases keep the review's look clock.
test('the three cases: 30 pull requests under 10 minutes met; one outcome watching another wait, then woken by the clock; the build-time metric wait', async () => {
  const a = install([{ status: 'done', result: 'met', verdict: 'met', lines: [{ line: 1, result: 'met', value: '30 of 30, slowest 9.0 min', method: 'gh -R <repo> pr list --state merged -L 30; slowest CI run of each head' }] }],
    { lines: ['30 pull requests merge with CI under 10 minutes each, within 30 days'] });
  await a.pass();
  assert.notEqual(a.db.ticket('G').stage, 'done', 'case a: the review\'s met closes nothing while the line\'s proof has not met it');
  assert.equal(a.db.lines('G')[0].value, null, 'case a: the review\'s measure is not stored on a line with a proof');
  const b = install([wait(240, { wakeOn: { events: ['ticket.upsert'], ticket: 'G-7' } })]);
  await b.pass();
  assert.equal(holdReason(b.db, b.db.ticket('G'))?.code, 'watch', 'case b: wait');
  b.clock.now = T0 + GAP_WAIT;
  await b.pass();
  assert.equal(b.reviews(), 2, 'case b: the look at the finished line');
  b.clock.now = T0 + 238 * MIN;
  await b.pass(1);
  assert.equal(b.reviews(), 3, 'case b: woken by the clock');
  assert.equal(b.db.lines('G')[0].wake, null, 'a line with a proof wakes its proof check, never the review');
  const c = install([{ status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 1, result: 'wait', look: 1440 }] }],
    { lines: ['The last 20 builds average under 4 minutes'] });
  await c.pass();
  assert.equal(holdReason(c.db, c.db.ticket('G'))?.code, 'watch', 'case c: wait');
  assert.equal(c.db.lines('G')[0].next, T0 + 1440 * MIN);
});

test('more with a line at wait files work only for the line not met', async () => {
  const db = open();
  const tracker = fakeTracker();
  const { code } = builtins({ tracker });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body: BODY(['a', 'b']) }); // old data: lines with no proof
  filed(db, 'G'); // a review files its fixes only on a fully filed outcome
  const review = { verdict: 'more', lines: [{ line: 1, result: 'wait', next: 60, value: 'v', method: 'm' }, { line: 2, result: 'not met' }],
    tickets: [{ title: 'Push a', line: 1 }] };
  const out = await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(out.verdict, 'more');
  assert.deepEqual(tracker.made.map(t => t.title), ['Make this true: b'], 'the ticket for the wait line is dropped; the fallback skips it');
});

test('a line whose engine-made ticket already closed gets no second one: the run notes it and files nothing for that line', async () => {
  const db = open();
  const tracker = fakeTracker();
  const { code } = builtins({ tracker });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body: BODY(['a', 'b']) }); // old data: lines with no proof
  db.upsertTicket({ id: 'G-1', source: 's', parent: 'G', line: 2, title: 'Make this true: b', job: 'build', intent: 'closed' });
  filed(db, 'G'); // a review files its fixes only on a fully filed outcome
  assert.equal(db.ticket('G-1').stage, 'done');
  db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:G#2:review/apply:1', body: { text: 'sent back once' } }); // the review was sent back once already
  const review = { verdict: 'more', lines: [{ line: 1, result: 'not met' }, { line: 2, result: 'not met' }] };
  await code['outcome.apply']({ db, run: 'G#2', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.deepEqual(tracker.made.map(t => t.title), ['Make this true: a'], 'line 2 is not filed a second time');
  assert.match(db.entries('G', 'note').find(e => e.key === 'tried:G#2').body.text, /line 2: the engine's own ticket/);
});
