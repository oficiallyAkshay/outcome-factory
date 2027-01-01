// The missed-look alarm of the outcome watch (src/watch.mjs): when a watcher's look is late by more than one look interval, because
// no look started (the engine was down) or its looks keep failing, the engine asks one question on the watcher that names it and its
// last good look. It asks once per gap, holds no look, and the next good look closes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { missedLooks } from '../src/watch.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { clock as said } from '../src/time.mjs';
import { GAP_WAIT } from '../src/gap-lines.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md', retries: 1 },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const MIN = 60_000, T0 = Date.UTC(2026, 11, 10, 12);
const SINCE = Date.UTC(2026, 11, 10, 12), LAST = said(SINCE, { day: true, now: SINCE });

// One loop: the line has its own proof (src/line-proof.mjs), so the review measures nothing; its entry gives only `look`, the
// minutes to its own next look (src/watch.mjs lookClock). That look clock is the watch these alarms guard.
const wait = next => ({ status: 'done', result: 'watching', verdict: 'wait', lines: [{ line: 1, result: 'wait', look: next }] });

// A watcher on a clock the test moves; `look` gives each look's answer (or throws), and a new controller is a new engine start.
function install({ tracker = {} } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const state = { look: () => wait(60) };
  const adapters = { agent: { run: async () => state.look() }, tracker: { name: 'fake', create: async () => { throw new Error('no filing'); }, ...tracker } };
  const engine = () => { const { code, waits } = builtins(adapters); return createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW }, code, waits, adapters }); };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'Goal\n\n## Done when\n- Outcome G-7 meets all its lines' });
  // Fully filed: a finished session ticket serves the line (an outcome with a line no session ticket serves starts no look).
  db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Point the watch at G-7' });
  const questions = () => db.entries('G', 'question');
  const pass = async (c, n = 4) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } };
  // The first look, then the one look at the finished line GAP_WAIT after its ticket closed (src/gap-lines.mjs): it files, judges no
  // line and leaves the look clock where the first look set it.
  const first = async c => { await pass(c); clock.now = T0 + GAP_WAIT; await pass(c); };
  return { db, clock, state, engine, questions, pass, first };
}

test('a look overdue by more than one interval raises exactly one question naming the watcher and its last look', async () => {
  const { db, clock, engine, questions, first } = install();
  const c = engine();
  await first(c);
  assert.equal(db.lines('G')[0].next, T0 + 60 * MIN, 'the first look set the next one, one interval out');
  clock.now = T0 + 40 * MIN; // past the first read of the line's own proof (src/proof-schedule.mjs FIRST_AFTER)
  assert.equal(c.nextDue(), 18 * MIN, 'the timer wakes for the next look, two minutes before its slot');
  clock.now = T0 + 120 * MIN; // the next look is overdue by exactly one interval: no alarm yet
  assert.equal(await missedLooks(db), 0);
  assert.equal(questions().length, 0);
  clock.now = T0 + 121 * MIN;
  assert.equal(await missedLooks(db), 1, 'overdue by more than one interval');
  assert.equal(await missedLooks(db), 0, 'a second check in the same gap asks nothing');
  clock.now = T0 + 300 * MIN;
  assert.equal(await missedLooks(db), 0, 'nor a later one');
  const q = questions();
  assert.equal(q.length, 1, 'exactly one question');
  assert.match(q[0].body.text, /Watcher G/);
  assert.match(q[0].body.text, new RegExp(LAST));
  assert.match(q[0].body.body, /no look has started/);
  assert.equal(db.openQuestion('G').round, 1);
  assert.equal(db.ticket('G').stage, 'ready', 'the alarm holds no look');
  assert.notEqual(explainer(db, layoutOf(LANES, 2, []))(db.ticket('G')), 'Waits for your answer', 'the board does not read it as waiting for him');
});

test('the timer wakes for the alarm and one tick raises it', async () => {
  const { db, clock, state, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  // Every look from here hangs: it never ends, so no good look comes.
  state.look = () => new Promise(() => {});
  clock.now = T0 + 60 * MIN;
  await c.tick();
  assert.equal(c.nextDue(), 60 * MIN + 1, 'the next deadline is the alarm, one interval after the look fell due');
  clock.now = T0 + 121 * MIN;
  await c.tick();
  assert.equal(questions().length, 1);
  assert.match(questions()[0].body.text, new RegExp(`Watcher G has had no good look since ${LAST}`));
  await c.tick();
  assert.equal(questions().length, 1, 'once per gap, not once per check');
});

test('at engine start a last look older than two intervals raises the same alarm, and the good look that follows closes it', async () => {
  const { db, clock, engine, questions, pass, first } = install();
  await first(engine());
  // The engine was down past two intervals; a new controller is the engine starting again.
  clock.now = T0 + 150 * MIN;
  const c = engine();
  await c.tick();
  const q = questions();
  assert.equal(q.length, 1, 'the first tick at start raises it');
  assert.match(q[0].body.text, new RegExp(`Watcher G has had no good look since ${LAST}`));
  assert.equal(q[0].body.missed, T0);
  await c.settle();
  await pass(c);
  assert.equal(db.runsOf('G').length, 3, 'the look ran with the alarm open (after the first look and the look at the finished line)');
  assert.equal(db.openQuestion('G'), null, 'the good look closed the alarm');
  assert.equal(questions().length, 1);
});

test('looks that keep failing for more than one interval raise the alarm, and a good look clears it', async () => {
  const { db, clock, state, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  // From the next look on, the agent is down: each look fails and waits to try again a minute later.
  state.look = () => { throw Object.assign(new Error('the agent service is down'), { retryAt: clock.now + MIN }); };
  clock.now = T0 + 60 * MIN;
  await pass(c);
  assert.equal(db.runsOf('G').length, 2, 'the look started');
  assert.equal(db.runsOf('G')[1].state, 'waiting', 'and fails, waiting to try again');
  for (const m of [90, 120]) { clock.now = T0 + m * MIN; await pass(c); }
  assert.equal(questions().length, 0, 'failing for one interval is not yet an alarm');
  clock.now = T0 + 122 * MIN;
  await pass(c);
  const q = questions();
  assert.equal(q.length, 1, 'failing for more than one interval raises it');
  assert.match(q[0].body.text, new RegExp(`Watcher G has had no good look since ${LAST}`));
  assert.match(q[0].body.body, /its looks since then have failed/);
  clock.now = T0 + 130 * MIN;
  await pass(c);
  assert.equal(questions().length, 1, 'still one question while the looks fail');
  assert.equal(db.runsOf('G')[1].state, 'waiting', 'the alarm does not stop the failing look from trying again');
  // The agent is back: the next try is a good look, and it clears the alarm.
  state.look = () => wait(60);
  clock.now = T0 + 132 * MIN;
  await pass(c);
  assert.equal(db.runsOf('G')[1].state, 'done', 'the look succeeded');
  assert.equal(db.openQuestion('G'), null, 'the good look cleared the alarm');
  assert.equal(db.ticket('G').stage, 'ready');
});

test('another question on the watcher replaces an open alarm', async () => {
  const { db, clock, engine, questions, pass } = install();
  await pass(engine());
  clock.now = T0 + 121 * MIN;
  await missedLooks(db);
  const { ask } = await import('../src/questions.mjs');
  const round = ask(db, 'G', { need: { kind: 'ticket' }, text: 'Is the billing fixed?', choices: [{ label: 'Billing fixed', description: 'Work starts again.' }], suggestion: 'Fix it', evidence: 'refused', quoted: true });
  assert.equal(round, 2, 'a new question, not the alarm round');
  assert.equal(db.openQuestion('G').round, 2);
  assert.equal(questions().length, 2);
  assert.equal(await missedLooks(db), 0, 'the same gap is not asked again');
});

// Looks keep a fixed slot (live, 2026-12-17: each gap was the interval plus the look's run time, so the slot drifted and the
// "at most 4 hours between looks" line failed by seconds): the next look is due one interval after the last look started.
test('the next look is due exactly one interval after the last look started, whatever its run time', async () => {
  const { db, clock, state, engine, pass, first } = install();
  const c = engine();
  state.look = () => { clock.now += 65_000; return wait(240); }; // each look runs 65 seconds
  await first(c);
  assert.equal(db.lines('G')[0].next, T0 + 240 * MIN, 'due 4 hours after the first look started, not after it ended');
  clock.now = T0 + 240 * MIN;
  await pass(c);
  assert.equal(db.runsOf('G').length, 3, 'the second look ran in its slot');
  assert.equal(db.lines('G')[0].next, T0 + 480 * MIN, 'and the slot did not drift');
});

// The engine was down past a slot (live, 2026-12-15 12:15 to 2026-12-16 02:59 UTC: no run of any ticket in between, and the note
// came on the first tick after the start): the first tick posts the missed-look note and starts the look at once.
test('a missed slot posts a missed-look note and runs the look on the first tick after the engine starts', async () => {
  const { db, clock, engine, pass } = install();
  await pass(engine());
  clock.now = T0 + 14 * 60 * MIN + 44 * MIN;
  const c = engine();
  await c.tick();
  const notes = db.keyed('missed:G:');
  assert.equal(notes.length, 1, 'one missed-look note');
  assert.equal(notes[0].at, clock.now, 'posted on the first tick');
  assert.match(notes[0].body.text, new RegExp(`Watcher G missed its look: no good look since ${LAST}`));
  assert.equal(db.runsOf('G').length, 2, 'the same tick started the missed look');
  await c.settle();
  assert.equal(db.lines('G')[0].next, clock.now + 60 * MIN, 'the next slot counts from the look that ran');
});

// A fixed slot alone still ran over (live, 2026-12-18: the looks after pull request 333 started 0 to 17 seconds after their slot, so
// a gap was the interval plus the second start's delay): a look may start up to two minutes before its slot, and the next slot counts
// from that start, so each gap is at most the interval while a start is less than two minutes late.
test('a look may start two minutes before its slot, so a late start never makes a gap longer than the interval', async () => {
  const { db, clock, state, engine, pass, first } = install();
  const c = engine();
  state.look = () => wait(240);
  await first(c);
  clock.now = T0 + 40 * MIN; // past the first read of the line's own proof
  assert.equal(c.nextDue(), 198 * MIN, 'the timer wakes two minutes before the slot');
  clock.now = T0 + 238 * MIN - 1;
  await pass(c);
  assert.equal(db.runsOf('G').length, 2, 'no look sooner than two minutes before its slot');
  clock.now = T0 + 238 * MIN + 17_000; // the start is 17 seconds late
  await pass(c);
  const starts = db.runsOf('G').map(r => r.started).sort((a, b) => a - b).filter((_, i) => i !== 1); // the look at the finished line is no slot
  assert.equal(starts.length, 2, 'the second look ran');
  assert.ok(starts[1] - starts[0] <= 240 * MIN, `the gap is at most 4 hours: ${(starts[1] - starts[0]) / 1000} s`);
  assert.equal(db.lines('G')[0].next, starts[1] + 240 * MIN, 'the next slot counts from the start');
});

// The engine was down from 2026-12-15 12:21 to 2026-12-16 02:59 UTC (live: its Mac slept), so the alarm came 10.7 hours after the
// look fell due. The tracker holds a deadline the engine sets after each
// look (Linear: the ticket's SLA, which Linear marks breached on the board by itself): the time that look counts as missed.
test('each look sets the tracker deadline to the time its next look counts as missed, and the end of the watch clears it', async () => {
  const sent = [];
  const { db, clock, state, engine, pass, first } = install({ tracker: { deadline: async (id, at) => { sent.push([id, at]); } } });
  db.upsertTicket({ id: 'G', source: 'fake', job: 'review', intent: 'open', title: 'Goal', body: 'Goal\n\n## Done when\n- Outcome G-7 meets all its lines' });
  const c = engine();
  await first(c);
  assert.deepEqual(sent, [['G', T0 + 120 * MIN]], 'one interval after the next look fell due');
  await pass(c);
  assert.equal(sent.length, 1, 'an unchanged deadline is not sent again');
  clock.now = T0 + 60 * MIN;
  await pass(c);
  assert.deepEqual(sent.at(-1), ['G', T0 + 180 * MIN], 'the good look moved it');
  state.look = () => wait(0); // the review ends its own look clock (look: 0); the line's own proof still reads it
  clock.now = T0 + 120 * MIN;
  await pass(c);
  assert.deepEqual(sent.at(-1), ['G', null], 'the watch ended: the deadline is cleared');
});

test('the Linear deadline is the issue SLA: set to the missed-look time from now, and cleared with null', async () => {
  const { linear } = await import('../adapters/tracker/linear.mjs');
  const calls = [];
  const fetchImpl = async (u, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000', 'x-ratelimit-requests-reset': '0' }) }); };
  const t = linear({ apiKey: 'test-key', team: 'OSS', fetchImpl, now: () => T0 });
  await t.deadline('OSS-1', T0 + 240 * MIN);
  await t.deadline('OSS-1', null);
  assert.match(calls[0].query, /slaBreachesAt:\$b,slaStartedAt:\$s/);
  assert.deepEqual(calls.map(c => c.variables), [
    { i: 'OSS-1', b: '2026-12-10T16:00:00.000Z', s: '2026-12-10T12:00:00.000Z' },
    { i: 'OSS-1', b: null, s: null }]);
});

// A work stream that is off, or has 0 slots, starts no look, so its watcher's look is never late while it is off.
const OFF = [{ id: 'l', catchAll: true, slots: 2, mode: 'off' }], NONE = [{ id: 'l', catchAll: true, slots: 0 }];

for (const [name, lanes] of [['is off', OFF], ['has 0 slots', NONE]]) {
  test(`a watcher whose work stream ${name} raises no late-look question`, async () => {
    const { db, clock, engine, questions, pass } = install();
    const c = engine();
    await pass(c);
    c.configure({ lanes });
    clock.now = T0 + 300 * MIN;
    await c.tick();
    assert.equal(db.runsOf('G').length, 1, 'no look started in the stream');
    assert.equal(questions().length, 0, 'a look that cannot start is not late');
    assert.equal(c.nextDue(), null, 'no alarm on the timer');
  });
}

test('when the stream comes back on, the look runs and is late only one interval after that', async () => {
  const { db, clock, state, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  c.configure({ lanes: OFF });
  clock.now = T0 + 300 * MIN;
  await c.tick();
  state.look = () => new Promise(() => {}); // the look after the stream comes back hangs: no good look comes
  c.configure({ lanes: LANES });
  await c.tick();
  assert.equal(db.runsOf('G').length, 2, 'the look started when the stream came back on');
  assert.equal(questions().length, 0, 'not late at the moment it came back');
  clock.now = T0 + 360 * MIN;
  assert.equal(await missedLooks(db), 0, 'one interval after it came back: not late yet');
  clock.now = T0 + 361 * MIN;
  assert.equal(await missedLooks(db), 1, 'late once one interval has passed since the stream came back on');
});

test('an open late-look question closes when its work stream goes off', async () => {
  const { db, clock, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  clock.now = T0 + 121 * MIN;
  assert.equal(await missedLooks(db), 1);
  assert.equal(db.openQuestion('G').round, 1);
  c.configure({ lanes: OFF });
  await c.tick();
  assert.equal(db.openQuestion('G'), null, 'the stream went off: the question closed');
  assert.match(db.entries('G', 'note').at(-1).body.text, /Question 1 is closed with no answer needed: its work stream is off/);
  assert.equal(questions().length, 1);
});

// A look the engine holds back itself (an open child ticket, an open blocker, a hold) cannot start, so it is not late (OSS-4457).
const child = db => db.upsertTicket({ id: 'K', source: 's', parent: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Fix it' });

test('a watched outcome with an open child ticket raises no late question, and its look is due when the child ends', async () => {
  const { db, clock, state, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  child(db);
  clock.now = T0 + 300 * MIN;
  assert.equal(await missedLooks(db, {}, {}, undefined, 0, () => false, () => true), 0, 'held by the open child: not late');
  assert.equal(questions().length, 0);
  state.look = () => new Promise(() => {});
  db.upsertTicket({ id: 'K', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 1, title: 'Fix it' });
  assert.equal(await missedLooks(db), 0, 'the child ended: the look falls due now, one interval after that it is late');
  clock.now = T0 + 300 * MIN + 61 * MIN;
  assert.equal(await missedLooks(db), 1, 'late one interval after the hold ended');
});

test('the controller reads an open child as the reason: no late question while it is open', async () => {
  const { db, clock, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  child(db);
  clock.now = T0 + 300 * MIN;
  await c.tick();
  assert.equal(questions().length, 0, 'the board says it waits for the child, so the look is not late');
});

test('an open late question closes with a note when an open child ticket is the reason', async () => {
  const { db, clock, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  clock.now = T0 + 121 * MIN;
  assert.equal(await missedLooks(db), 1);
  child(db);
  await c.tick();
  assert.equal(db.openQuestion('G'), null, 'the child holds the look: the question closed');
  assert.match(db.entries('G', 'note').at(-1).body.text, /Question 1 is closed with no answer needed: the engine holds its look back \(an open child ticket/);
  assert.equal(questions().length, 1);
});

test('a look that nothing holds back and that does not start still raises the question', async () => {
  const { db, clock, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  clock.now = T0 + 121 * MIN;
  assert.equal(await missedLooks(db, {}, {}, undefined, 0, () => false, () => false), 1);
  assert.equal(questions().length, 1);
});

test('an old pass-over mark does not hide the question when a free slot did not start the look', async () => {
  const { db, clock, state, engine, questions, pass } = install();
  const c = engine();
  await pass(c);
  db.kv('pickwait:G', clock.now); // a mark left by an earlier pass; no pass of this tick found the watcher without a slot
  state.look = () => new Promise(() => {});
  clock.now = T0 + 121 * MIN;
  await c.tick();
  assert.equal(questions().length, 1, 'the stale mark is no proof that the look waits for a slot');
});
