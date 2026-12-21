// Every wait names what ends it (src/until.mjs). A step stored as only its failure, with nothing to end it, was started at every
// recheck: the job read the old failure instead of running the step, and waited again, until a hand edit set the step to redo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { executeRun, runJob, bundleOf } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { checkReleases } from '../src/release-wait.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { untilFault, holdWait, HOLD_MAX, mendWaits } from '../src/until.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const MIN = 60_000, DAY = 24 * 3600_000;
const FAULT = 'linear: Argument Validation Error';
const crash = { id: 'crash', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'push', kind: 'code', run: 'push' }] };
const LANES = [{ id: 'main', catchAll: true, slots: 1 }];

// A board with one ticket whose push step fails while `fail` says so; the clock is the test's.
function world({ policy = { unknownTries: 0 } } = {}) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const s = { db, fail: true, makes: 0, pushes: 0, clock: { get: () => t, add: ms => (t += ms) } };
  s.code = { make: () => { s.makes++; return 'made'; }, push: () => { s.pushes++; if (s.fail) throw Object.assign(new Error(FAULT), { kind: 'fatal' }); return 'pushed'; } };
  s.ctl = (o = {}) => createController(db, { lanes: LANES, slots: 1, runbooks: { crash }, code: s.code, policy, ...o });
  s.ticket = id => db.upsertTicket({ id, source: 'test', title: id, job: 'crash', outcome: id, intent: 'open' });
  return s;
}
const turn = async c => { await c.tick(); await c.settle(); };
const stages = (db, id) => db.entries(id, 'stage').length;

test('the writer refuses a waiting step that names nothing to end it, and takes each kind of wait', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'K', source: 'test', job: 'crash' });
  db.startRun({ id: 'K#1', ticket: 'K', job: 'crash' });
  for (const out of [undefined, null, {}, { failure: { error: FAULT } }, { until: {} }, { until: { kind: 'time' } }, { until: { kind: 'question', ticket: 'K' } },
    { until: { kind: 'ticket' } }, { until: { kind: 'event' } }, { until: { kind: 'event', events: [], recheck: false } }, { until: { kind: 'later', at: 1 } }])
    assert.throws(() => db.setStep('K#1', 's', 'waiting', out), /is not written as waiting/, JSON.stringify(out));
  assert.ok(!db.step('K#1', 's'), 'nothing was written');
  for (const until of [{ kind: 'time', at: 5 }, { kind: 'question', ticket: 'K', round: 1, answer: true }, { kind: 'ticket', ticket: 'X' }, { kind: 'event', events: ['pr.merged'] }, { kind: 'event', events: [] }, { kind: 'event', events: ['release-wait'], recheck: false }]) {
    db.setStep('K#1', 's', 'waiting', { until });
    assert.deepEqual(db.waitingStep('K#1').output.until, until);
  }
  assert.equal(untilFault({ kind: 'time', at: 1 }), null);
  db.setStep('K#1', 's', 'done', null); // every other state needs no way out
});

test('each wait the engine writes names what ends it', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const run = (id, runbook, engine) => { db.upsertTicket({ id, source: 'local', title: id, job: runbook.id, repo: 'engine', intent: 'open' }); db.startRun({ id: `${id}#1`, ticket: id, job: runbook.id, runbook: bundleOf({ [runbook.id]: runbook }, runbook.id) }); return executeRun(db, `${id}#1`, { runbooks: { [runbook.id]: runbook }, ...engine }); };
  const until = id => db.waitingStep(`${id}#1`).output.until;
  const wait = { id: 'w', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
  // A wait check that is not met: its events and the recheck end it; one with no events is checked again at the recheck.
  await run('E-1', wait, { waits: { merged: Object.assign(() => false, { wake: ['pr.merged'] }) } });
  assert.deepEqual(until('E-1'), { kind: 'event', events: ['pr.merged'] });
  await run('E-2', wait, { waits: { merged: () => false } });
  assert.deepEqual(until('E-2'), { kind: 'event', events: [] });
  // A short fault: its retry time.
  const short = await run('T-1', wait, { waits: { merged: () => { throw Object.assign(new Error('socket hang up'), { kind: 'transient' }); } } });
  assert.deepEqual(until('T-1'), { kind: 'time', at: short.retryAt });
  // A break with no cause found: the time it runs again.
  const boom = { push: () => { throw Object.assign(new Error('boom'), { kind: 'fatal' }); } };
  const retry = await run('U-1', crash, { code: { make: () => 'made', ...boom } });
  assert.equal(retry.kind, 'retry');
  assert.deepEqual(until('U-1'), { kind: 'time', at: retry.retryAt });
  // A failure he is asked about: only his answer ends it. The same break on another ticket waits on that question.
  const policy = { unknownTries: 0 };
  await run('Q-1', crash, { code: { make: () => 'made', ...boom }, policy });
  const round = db.openQuestion('Q-1').round;
  assert.deepEqual(until('Q-1'), { kind: 'question', ticket: 'Q-1', round, answer: true });
  const joined = await run('Q-2', crash, { code: { make: () => 'made', ...boom }, policy });
  assert.deepEqual(joined.joins, { ticket: 'Q-1', round });
  assert.deepEqual(until('Q-2'), { kind: 'question', ticket: 'Q-1', round });
  // An agent's own question: his answer, or its close.
  const agent = { id: 'a', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
  const blocked = q => ({ agent: { run: async () => { throw Object.assign(new Error('agent blocked'), { kind: 'fatal', blocked: true, question: { choices: [{ label: 'Pay', description: 'It costs 5 dollars a month.' }, { label: 'Skip', description: 'The report is not sent.' }], suggestion: 'Pay', evidence: ['the plan has no alerts'], files: [], lost: [], ...q } }); } } });
  await run('B-1', agent, { adapters: { tracker: local({ db }), ...blocked({ text: 'Pay for the alerts plan?', class: 'money' }) } });
  assert.deepEqual(until('B-1'), { kind: 'question', ticket: 'B-1', round: db.openQuestion('B-1').round });
  // A wait for a self-updating tool's release: only the updater pass ends it, and that pass gives it a time of now.
  const updaters = [{ tool: 'tidy-tool', machine: 'build Mac', version: 'tidy-tool --version' }];
  await run('R-1', agent, { rules: { updaters }, adapters: { tracker: local({ db }), ...blocked({ text: 'How does tidy-tool 0.2.1 reach the build Mac?', class: 'release' }) } });
  assert.deepEqual(until('R-1'), { kind: 'event', events: ['release-wait'], recheck: false });
  await checkReleases(db, updaters, { read: async () => '0.2.1' });
  assert.deepEqual(until('R-1'), { kind: 'time', at: t });
});

// The run of DL-b9d911f3bc, replayed: the step failed, he answered Try again, it failed the same way, and the engine held it.
test('after Try again and the same failure the step itself runs again, and once it succeeds the run ends done', async () => {
  const s = world(), { db } = s;
  s.ticket('DL-1');
  const c = s.ctl();
  await turn(c);
  const [r] = db.runsOf('DL-1');
  assert.equal(s.pushes, 1);
  const q = db.openQuestion('DL-1');
  if (q) assert.ok(answer(db, 'DL-1', { round: q.round, choice: 'Try again' }));
  await turn(c);
  assert.equal(s.pushes, 2, 'his Try again ran the step again');
  assert.equal(db.run(r.id).state, 'waiting');
  assert.match(db.alarms().find(a => a.key === `engine:ask:${r.id}`)?.text ?? '', /same way after your answer/);
  const held = db.waitingStep(r.id);
  assert.equal(held.output.until.kind, 'time', 'the hold names the time its step runs again');
  s.fail = false; // the release with the fix is running
  s.clock.add(held.output.until.at - s.clock.get());
  await turn(c);
  assert.equal(s.pushes, 3, 'the step\'s own function was called again');
  assert.equal(s.makes, 1, 'the done step did not run again');
  assert.equal(db.run(r.id).state, 'done');
});

test('a step that keeps failing runs at growing intervals, never at the fixed recheck, and writes no stage entry while nothing changes', async () => {
  const s = world(), { db } = s;
  s.ticket('G-1');
  const c = s.ctl({ recheck: 2 * MIN });
  await turn(c);
  const q = db.openQuestion('G-1');
  if (q) assert.ok(answer(db, 'G-1', { round: q.round, choice: 'Try again' }));
  await turn(c);
  const [r] = db.runsOf('G-1');
  const waits = [];
  for (let i = 0; i < 3; i++) {
    const held = db.waitingStep(r.id), at = held.output.until.at, pushes = s.pushes, seen = stages(db, 'G-1');
    waits.push(at - s.clock.get());
    // Rechecks before its time start no job and change no stage.
    for (let k = 0; k < 4 && s.clock.get() + 2 * MIN < at; k++) { s.clock.add(2 * MIN); await turn(c); }
    assert.equal(s.pushes, pushes, 'the recheck does not run the held step');
    assert.equal(stages(db, 'G-1'), seen, 'no stage entry while nothing changed');
    s.clock.add(at - s.clock.get());
    await turn(c);
    assert.equal(s.pushes, pushes + 1, 'at its time the step runs again');
    assert.equal(db.run(r.id).state, 'waiting');
  }
  assert.ok(waits[0] > 2 * MIN && waits[1] > waits[0] && waits[2] > waits[1], `each wait is longer: ${waits}`);
  assert.deepEqual(waits, [1, 2, 3].map(n => holdWait(n, 10 * MIN)));
  assert.equal(holdWait(20, 10 * MIN), HOLD_MAX, 'the wait stops growing at a day');
});

test('the engine starts on a database that holds the old dead wait, and the run goes on with no hand edit', async () => {
  const s = world(), { db } = s;
  s.ticket('DL-2');
  const run = 'DL-2#1';
  db.startRun({ id: run, ticket: 'DL-2', job: 'crash', runbook: bundleOf({ crash }, 'crash') });
  db.setStep(run, 'crash/make', 'done', 'made');
  // As main's code stored it: the failure and nothing else, with his Try again on the question before.
  db.raw.prepare('INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)').run(run, 'crash/push', 'waiting', 0, JSON.stringify({ failure: { error: FAULT } }), s.clock.get());
  // A question wait stored the same old way keeps its question as the way out.
  s.ticket('OLD-Q');
  db.startRun({ id: 'OLD-Q#1', ticket: 'OLD-Q', job: 'crash', runbook: bundleOf({ crash }, 'crash') });
  db.raw.prepare('INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)').run('OLD-Q#1', 'crash/make', 'waiting', 0, JSON.stringify({ asked: 4, question: 'Which file?' }), s.clock.get());
  db.moveRun(run, ['running'], 'waiting'); db.moveRun('OLD-Q#1', ['running'], 'waiting');
  s.fail = false;
  const said = [];
  const c = s.ctl({ log: m => said.push(m) });
  assert.ok(said.some(m => /2 given a way out/.test(m)), said.join('\n'));
  assert.deepEqual(db.waitingStep('OLD-Q#1').output.until, { kind: 'question', ticket: 'OLD-Q', round: 4 });
  await turn(c);
  assert.equal(s.pushes, 1, 'the held step ran');
  assert.equal(db.run(run).state, 'done');
});

test('a new engine version runs a step held on a failure once more, and the same version does not', async () => {
  const s = world(), { db } = s;
  const hold = id => {
    s.ticket(id);
    db.startRun({ id: `${id}#1`, ticket: id, job: 'crash', runbook: bundleOf({ crash }, 'crash') });
    db.setStep(`${id}#1`, 'crash/make', 'done', 'made');
    db.setStep(`${id}#1`, 'crash/push', 'waiting', { failure: { error: FAULT }, holds: 6, until: { kind: 'time', at: s.clock.get() + DAY } });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  };
  hold('V-1');
  db.meta('engine-version', '1.0.0');
  s.fail = false;
  const c = s.ctl({ version: '1.1.0' });
  await turn(c);
  assert.equal(s.pushes, 1, 'the held step ran once more');
  assert.equal(db.run('V-1#1').state, 'done');
  hold('V-2');
  await turn(s.ctl({ version: '1.1.0' }));
  assert.equal(s.pushes, 1, 'a restart on the same version leaves the hold to its time');
  assert.equal(db.run('V-2#1').state, 'waiting');
});

test('an error while the fix is linked does not lose the fix: the next try finds the filed ticket and links it', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'L-1', source: 'local', title: 'L-1', job: 'crash', parent: 'O-1', outcome: 'O-1', line: 1 });
  const run = 'L-1#1';
  db.startRun({ id: run, ticket: 'L-1', job: 'crash', runbook: bundleOf({ crash }, 'crash') });
  const own = local({ db });
  let refuse = true;
  // The tracker refuses the first link, as Linear did; the run's own handle (forDb) is the same tracker.
  const tracker = { ...own, forDb: undefined, block: async (...a) => { if (refuse) { refuse = false; throw Object.assign(new Error(FAULT), { kind: 'fatal' }); } return own.block(...a); } };
  const engine = { runbooks: { crash }, rules: { filing: { alarms: { under: 'FIXES', repo: 'engine' } } }, policy: { unknownTries: 0 }, adapters: { tracker },
    code: { make: () => 'made', push: () => { throw Object.assign(new Error('the agent process ended with no reply'), { kind: 'fatal' }); } } };
  const fixes = () => db.tickets().filter(x => /^Fix the engine fault/.test(x.title ?? ''));
  const first = await executeRun(db, run, engine);
  assert.equal(first.state, 'waiting', JSON.stringify(first));
  assert.equal(fixes().length, 1, 'the fix is filed');
  assert.deepEqual(db.ticket('L-1').blockers ?? [], [], 'the link was refused');
  assert.equal(db.waitingStep(run).output.until.kind, 'time');
  t = db.waitingStep(run).output.until.at;
  assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: t + MIN }));
  const next = await executeRun(db, run, engine);
  assert.equal(next.state, 'cancelled', JSON.stringify(next));
  assert.equal(fixes().length, 1, 'no second fix');
  assert.deepEqual(db.ticket('L-1').blockers, [fixes()[0].id], 'the ticket waits on the fix filed before');
});

test('runJob runs a held failure with no question again, and never asks it again first', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'H-1', source: 'test', job: 'crash' });
  db.startRun({ id: 'H-1#1', ticket: 'H-1', job: 'crash' });
  db.setStep('H-1#1', 'crash/make', 'done', 'made');
  db.setStep('H-1#1', 'crash/push', 'waiting', { failure: { error: FAULT }, until: { kind: 'time', at: 0 } });
  let pushes = 0;
  const res = await runJob(db, { run: 'H-1#1', runbook: crash, ticket: db.ticket('H-1'), code: { make: () => 'x', push: () => { pushes++; return 'pushed'; } } });
  assert.equal(res.state, 'done');
  assert.equal(pushes, 1);
  assert.equal(db.entries('H-1', 'question').length, 0);
});

test('the card says what ends each kind of wait, read from its way out', () => {
  const db = open(':memory:', { now: () => Date.UTC(2026, 11, 21, 18, 0) });
  const why = (id, out) => {
    db.upsertTicket({ id, source: 'test', title: id, job: 'crash', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'crash' });
    db.setStep(`${id}#1`, 'crash/push', 'waiting', out);
    db.moveRun(`${id}#1`, ['running'], 'waiting');
    return explainer(db, layoutOf(LANES))(db.ticket(id));
  };
  const at = Date.UTC(2026, 11, 21, 18, 40);
  assert.equal(why('W-1', { asked: 1, until: { kind: 'question', ticket: 'W-1', round: 1 } }), 'Waits for your answer');
  assert.equal(why('W-2', { failure: { error: 'x' }, joins: { ticket: 'W-1', round: 1 }, until: { kind: 'question', ticket: 'W-1', round: 1 } }), 'waits on question 1 of W-1: the same fault stopped both');
  assert.equal(why('W-3', { until: { kind: 'ticket', ticket: 'W-1' } }), 'waits for W-1 to finish');
  assert.equal(why('W-4', { wake: ['pr.opened'], until: { kind: 'event', events: ['pr.opened'] } }), 'waits for pr.opened');
  assert.equal(why('W-5', { until: { kind: 'event', events: [] } }), 'waits at step crash/push');
  assert.equal(why('W-6', { release: { tool: 'tidy-tool', machine: 'build Mac', version: '0.2.1' }, until: { kind: 'event', events: ['release-wait'], recheck: false } }), 'waits for tidy-tool 0.2.1 on build Mac');
  assert.equal(why('W-7', { failure: { error: FAULT }, holds: 2, until: { kind: 'time', at } }), `runs its step again at 18:40 UTC after a failure: ${FAULT}`);
  assert.equal(why('W-8', { until: { kind: 'time', at } }), 'waits until 18:40 UTC at step crash/push');
  assert.match(why('W-9', { kind: 'transient', error: 'socket hang up', until: { kind: 'time', at } }), /waits out a fault, then tries again: socket hang up/);
  // A wait stored before `until`, not yet mended at start, still names its step.
  db.upsertTicket({ id: 'W-10', source: 'test', title: 'W-10', job: 'crash', intent: 'open' });
  db.startRun({ id: 'W-10#1', ticket: 'W-10', job: 'crash' });
  db.raw.prepare('INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)').run('W-10#1', 'crash/push', 'waiting', 0, '{}', db.now());
  db.moveRun('W-10#1', ['running'], 'waiting');
  assert.equal(explainer(db, layoutOf(LANES))(db.ticket('W-10')), 'waits at step crash/push');
});

test('at start an old pick wait keeps its question and an old event wait its events', () => {
  const db = open(':memory:');
  const old = (id, out) => {
    db.upsertTicket({ id, source: 'test', job: 'crash' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'crash' });
    db.raw.prepare('INSERT INTO steps (run,id,state,attempts,output,at) VALUES (?,?,?,?,?,?)').run(`${id}#1`, 's', 'waiting', 0, JSON.stringify(out), db.now());
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  };
  old('P-1', { picks: { round: 2, out: {}, repoAsk: { round: 3 } } });
  old('P-2', { wake: ['pr.merged'] });
  old('P-3', { retryAt: 77 });
  old('P-4', { release: { tool: 'tidy-tool', machine: 'build Mac', version: '0.2.1' } });
  assert.deepEqual(mendWaits(db).mended.sort(), ['P-1#1', 'P-2#1', 'P-3#1', 'P-4#1']);
  assert.deepEqual(db.waitingStep('P-1#1').output.until, { kind: 'question', ticket: 'P-1', round: 3 });
  assert.deepEqual(db.waitingStep('P-2#1').output.until, { kind: 'event', events: ['pr.merged'] });
  assert.deepEqual(db.waitingStep('P-3#1').output.until, { kind: 'time', at: 77 });
  assert.deepEqual(db.waitingStep('P-4#1').output.until, { kind: 'event', events: ['release-wait'], recheck: false });
  assert.deepEqual(mendWaits(db).mended, [], 'a second start mends nothing');
});
