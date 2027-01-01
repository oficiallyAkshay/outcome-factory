// The proof scheduler (src/proof-schedule.mjs): each typed event wakes its proof, a clock counts from the unlock, a locked proof is
// never due, "proof met" wakes a chained proof, a lock and a chain wait for the later of the two, one pending check per outcome, and
// the engine's timer wakes for the earliest due clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { githubHook } from '../adapters/github.mjs';
import { scheduleProofs, dueProofs, checkEnded, proofClockDue, nextCheckOf, askCheck, HELD_ON, HELD_AFTER, typedEvent, triggerOf, clockAt, clockDue, FIRST_CLOCK, MAX_GAP } from '../src/proof-schedule.mjs';

import { checkStarted } from '../src/proof-read.mjs';

const MIN = 60_000, HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 10, 12);
// A trigger written short: "Clock every 2 hours", "Event pr-merged" or "Event proof-met:<line key>", as its typed trigger.
const typedTrigger = t => {
  const [kind, ...w] = t.split(' ');
  if (kind === 'Clock') return { type: 'clock', every: Number(w[1]), unit: w[2] };
  const [event, line] = w[0].split(':');
  return { type: 'event', event, ...(line ? { line } : {}) };
};
const proofOf = trigger => ({ target: 'yes', window: null, trigger: typedTrigger(trigger), source: { type: 'judged-text', text: 'the build log', question: 'Did the build run?' }, readOn: 'anywhere' });

// An open outcome G whose lines carry proofs with these triggers, each line served by a build ticket G-<line> (closed unless `locked` names it).
function install(triggers, { locked = [] } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  const lines = triggers.map((t, i) => `- Line ${i + 1} holds [line-${i + 1}]`).join('\n');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: `Goal\n\n## Done when\n${lines}` });
  triggers.forEach((t, i) => db.setTypedProof('G', i + 1, proofOf(t)));
  triggers.forEach((_, i) => db.upsertTicket({ id: `G-${i + 1}`, source: 's', parent: 'G', line: i + 1, job: 'build', repo: 'r', title: `Build line ${i + 1}`, intent: locked.includes(i + 1) ? 'open' : 'closed' }));
  const pass = () => scheduleProofs(db).map(d => d.lines);
  return { db, clock, pass };
}

test('each typed event wakes its proof, and only after it arrives', async () => {
  const release = githubHook().event({ action: 'published', repository: { full_name: 'o/r' }, release: { id: 7, tag_name: 'v1.0.0' } }, { headers: { 'x-github-event': 'release' } });
  assert.equal(release.type, 'release.published');
  const cases = [
    ['ticket-done', db => db.addEvent({ key: 'k', source: 's', type: 'ticket.upsert', ticket: 'G-1', payload: { intent: 'closed' } })],
    ['pr-merged', db => db.addEvent({ key: 'k', source: 'github', type: 'pr.merged', ticket: 'G-1', payload: { number: 1 } })],
    ['ci-finished', db => db.addEvent({ key: 'k', source: 'github', type: 'check.finished', ticket: 'G' })],
    ['release-published', db => db.addEvent(release)],
    ['run-ended', db => { db.setIntent('G-1', 'open'); db.startRun({ id: 'G-1#1', ticket: 'G-1', job: 'build' }); db.moveRun('G-1#1', ['running'], 'done'); db.setIntent('G-1', 'closed'); }],
    ['report-landed', db => db.addEvent({ key: 'k', source: 'engine', type: 'report.landed', ticket: 'G' })],
  ];
  for (const [event, arrive] of cases) {
    const { db, clock, pass } = install([`Event ${event}`]);
    db.addEvent({ key: 'other', source: 'hook', type: 'sync.done', ticket: 'G' });
    if (event !== 'ticket-done') db.addEvent({ key: 'open', source: 's', type: 'ticket.upsert', ticket: 'G-1', payload: { intent: 'open' } });
    assert.deepEqual(pass(), [], `${event}: no proof is due before its event`);
    clock.now += MIN;
    arrive(db);
    clock.now += MIN;
    assert.deepEqual(pass(), [[1]], `${event} wakes its proof`);
  }
});

test('a stored event reads as its typed event, and a proof\'s trigger as the scheduler reads it', () => {
  assert.equal(typedEvent({ type: 'ticket.upsert', payload: { intent: 'open' } }), null);
  assert.equal(typedEvent({ type: 'sync.done' }), null);
  assert.deepEqual(triggerOf({ proof: { trigger: { type: 'event', event: 'proof-met', line: 'a' } } }), { event: 'proof-met', line: 'a' });
  assert.deepEqual(triggerOf({ proof: { trigger: { type: 'clock', every: 2, unit: 'hours' } } }), { clock: { every: 2, unit: 'hour', at: null, day: null } });
  assert.deepEqual(triggerOf({ proof: { trigger: { type: 'clock', at: '09:00', day: 'Monday' } } }), { clock: { every: 7, unit: 'day', at: '09:00', day: 'Monday' } });
  assert.equal(triggerOf({ proof: { trigger: { type: 'event', event: 'switch.ran' } } }), null, 'an event the engine does not hear is not scheduled');
  assert.equal(triggerOf({ proof: { trigger: { type: 'webhook' } } }), null);
  assert.equal(clockAt({ every: 1, unit: 'day', at: '09:00', day: null }, T0, T0 + 22 * HOUR), T0 + 45 * HOUR, 'a daily 09:00 clock is due at the next 09:00 after the last check');
});

test('a clock is counted from the unlock, and the timer wakes for the earliest due clock', () => {
  const { db, clock, pass } = install(['Clock every 2 hours'], { locked: [1] });
  clock.now = T0 + 5 * HOUR;
  assert.deepEqual(pass(), [], 'locked');
  db.upsertTicket({ id: 'G-1', source: 's', parent: 'G', line: 1, job: 'build', title: 'Build line 1', intent: 'closed' });
  const unlock = clock.now;
  assert.deepEqual(pass(), [[1]], 'its ticket is done: it is read at once, one reading after the last merge');
  checkEnded(db, 'G');
  assert.equal(proofClockDue(db, clock.now), unlock + 2 * HOUR, 'then on its own clock, which the open ticket never moved');
  clock.now = unlock + 2 * HOUR - 1;
  assert.deepEqual(pass(), []);
  clock.now = unlock + 2 * HOUR;
  assert.deepEqual(pass(), [[1]]);
  assert.equal(proofClockDue(db, clock.now), null, 'a pending check arms no timer');
  checkEnded(db, 'G');
  assert.equal(proofClockDue(db, clock.now), unlock + 4 * HOUR, 'then on its own 2 hour clock');
});

test('the extra daily readings leave a slow clock its own time', () => {
  const { db, clock, pass } = install(['Clock every 48 hours']);
  pass();
  const seen = [];
  for (let i = 0; i < 1440; i++) { clock.now += 5 * MIN; if (pass().length) { seen.push([(clock.now - T0) / MIN, !!dueProofs(db)[0].extra]); checkEnded(db, 'G'); } }
  assert.deepEqual(seen.filter(([, extra]) => !extra).map(([at]) => at), [2880, 5760], 'at its own times, counted from the unlock');
  assert.ok(seen.some(([, extra]) => extra));
});

test('no clock proof waits longer than the longest gap', () => {
  const daily = { every: 1, unit: 'day', at: '09:00', day: null };
  assert.equal(clockDue({ every: 7, unit: 'day', at: '09:00', day: 'Monday' }, T0, T0 + MIN), T0 + MIN + MAX_GAP, 'a weekly clock is read every day');
  assert.equal(clockDue({ every: 2, unit: 'minute', at: null, day: null }, T0, T0 + 5 * MIN), T0 + 6 * MIN, 'a faster clock keeps its own times');
  assert.equal(clockDue(daily, T0), T0 + FIRST_CLOCK, 'never checked: read soon');
});

test('the controller\'s timer wakes for the earliest due clock', async () => {
  const { db, clock } = install(['Clock every 3 hours', 'Clock every 1 hours']);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, adapters: {} });
  await c.tick(); await c.settle();
  assert.equal(c.nextDue(), FIRST_CLOCK, 'the slow clock is read soon after its unlock');
  clock.now += FIRST_CLOCK;
  await c.tick(); await c.settle();
  assert.deepEqual(dueProofs(db), [{ outcome: 'G', at: T0 + FIRST_CLOCK, lines: [1], extra: [1] }]);
});

test('a locked proof is never due, by clock or by event', () => {
  const { db, clock, pass } = install(['Clock every 1 minutes', 'Event pr-merged'], { locked: [1, 2] });
  db.addEvent({ key: 'm', source: 'github', type: 'pr.merged', ticket: 'G-2', payload: { number: 1 } });
  for (let i = 0; i < 5; i++) { clock.now += HOUR; assert.deepEqual(pass(), []); }
  assert.equal(proofClockDue(db, clock.now), null);
});

test('"proof met" wakes a chained proof', () => {
  const { db, clock, pass } = install(['Event ci-finished', 'Event proof-met:line-1']);
  assert.deepEqual(pass(), []);
  clock.now += MIN;
  db.markLine('G', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: T0 });
  clock.now += MIN;
  assert.deepEqual(pass(), [[2]]);
  assert.equal(db.eventsOf(['G']).filter(e => e.type === 'proof.met').length, 1, 'one proof met event for the line');
});

test('a proof with a lock and a "proof met" trigger waits for the later of the two', () => {
  // The chain first: line 1 is met while line 2 is locked; line 2 is due only at its unlock.
  const a = install(['Event ci-finished', 'Event proof-met:line-1'], { locked: [2] });
  a.db.markLine('G', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: T0 });
  a.clock.now += HOUR;
  assert.deepEqual(a.pass(), [], 'met, but still locked');
  a.db.upsertTicket({ id: 'G-2', source: 's', parent: 'G', line: 2, job: 'build', title: 'Build line 2', intent: 'closed' });
  assert.deepEqual(a.pass(), [[2]], 'due at the unlock');
  // The lock first: line 2 is unlocked while line 1 is not met; it is due only when line 1 is.
  const b = install(['Event ci-finished', 'Event proof-met:line-1']);
  assert.deepEqual(b.pass(), [], 'unlocked, but line 1 is not met');
  b.clock.now += HOUR;
  b.db.markLine('G', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: T0 });
  assert.deepEqual(b.pass(), [[2]]);
});

test('an outcome has at most one pending check: a clock due again while it is pending adds nothing', () => {
  const { db, clock, pass } = install(['Clock every 10 minutes', 'Event pr-merged']);
  assert.deepEqual(pass(), [], 'the first pass records the unlock');
  clock.now += 10 * MIN;
  assert.deepEqual(pass(), [[1]]);
  clock.now += 3 * HOUR;
  db.addEvent({ key: 'm', source: 'github', type: 'pr.merged', ticket: 'G-2', payload: { number: 1 } });
  assert.deepEqual(pass(), [], 'pending: nothing is added');
  assert.deepEqual(dueProofs(db), [{ outcome: 'G', at: T0 + 10 * MIN, lines: [1] }]);
  checkEnded(db, 'G');
  assert.deepEqual(pass(), [[1, 2]], 'the check ended: what fell due meanwhile is one new check');
  assert.equal(dueProofs(db).length, 1);
});

test('a closed outcome and a met line are not scheduled', () => {
  const { db, clock, pass } = install(['Clock every 1 hours', 'Clock every 1 hours']);
  pass();
  db.markLine('G', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: T0 });
  clock.now += HOUR;
  assert.deepEqual(pass(), [[2]]);
  checkEnded(db, 'G');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed', title: 'Goal' });
  clock.now += HOUR;
  assert.deepEqual(pass(), []);
  assert.equal(proofClockDue(db, clock.now), null);
});

test('a saved report writes the report landed event, which wakes its proof', () => {
  const { db, clock, pass } = install(['Event report-landed']);
  assert.deepEqual(pass(), []);
  clock.now += MIN;
  db.saveReport({ outcome: 'G', kind: 'full', at: '2026-12-10T12:01:00Z', achieved: 'Done.', missed: [], changed: {},
    lines: [{ text: 'Line 1 holds', state: 'met', evidence: 'Tests pass.' }], impact: [{ label: 'Runs', value: 1, unit: 'runs', source: { kind: 'runlog', ref: 'G' } }] });
  assert.deepEqual(db.eventsOf(['G']).filter(e => e.type === 'report.landed').map(e => e.payload), [{ kind: 'full' }]);
  clock.now += MIN;
  assert.deepEqual(pass(), [[1]]);
});

test('a chained proof missed once, then locked by a ticket another step filed, is checked once at the unlock, then once a day', () => {
  // OSS-3325 line 8: "proof met" of line 1 came once and the check read a miss; the outcome's review (not the why step) filed a
  // ticket under the line. When it is done, nothing else would wake the proof: its event cannot come again.
  const { db, clock, pass } = install(['Event ci-finished', 'Event proof-met:line-1']);
  db.markLine('G', 1, { state: 'met', count: 1, needed: 1, reason: 'met', since: T0 });
  clock.now += MIN;
  assert.deepEqual(pass(), [[2]], 'the chain wakes line 2 once');
  checkEnded(db, 'G');
  clock.now += HOUR;
  db.upsertTicket({ id: 'R-1', source: 's', parent: 'G', line: 2, job: 'build', title: 'Fix line 2', intent: 'open' });
  assert.deepEqual(pass(), [], 'locked by the review\'s ticket');
  clock.now += 2 * HOUR;
  db.upsertTicket({ id: 'R-1', source: 's', intent: 'closed' });
  assert.deepEqual(pass(), [[2]], 'checked once at the unlock');
  checkEnded(db, 'G');
  const at = clock.now;
  clock.now += HOUR;
  assert.deepEqual(pass(), [], 'only once at the unlock');
  assert.equal(proofClockDue(db, clock.now), at + DAY, 'the timer wakes one day after the last check');
  clock.now = at + DAY;
  assert.deepEqual(pass(), [[2]], 'its event cannot come again: checked again one day later');
});

test('a proof never checked is read once, half an hour after it unlocks, for an event that came before anyone listened', () => {
  const { db, clock, pass } = install(['Event ci-finished', 'Event proof-met:line-1'], { locked: [2] });
  assert.deepEqual(pass(), []);
  db.upsertTicket({ id: 'G-2', source: 's', parent: 'G', line: 2, job: 'build', title: 'Build line 2', intent: 'closed' });
  clock.now += MIN;
  assert.deepEqual(pass(), [[2]], 'its ticket is done: it is read at once, one reading after the last merge');
  checkEnded(db, 'G');
  assert.deepEqual(pass(), [], 'its event may still be on the way');
  assert.equal(proofClockDue(db, clock.now), T0 + 30 * MIN, 'the timer wakes for the first reading of line 1');
  clock.now = T0 + 30 * MIN;
  assert.deepEqual(pass(), [[1]], 'read once; a "proof met" line waits for its line');
  checkEnded(db, 'G');
  clock.now += 2 * DAY;
  assert.deepEqual(pass(), [], 'then only its event wakes it');
});

test('a release or CI proof that nothing can emit is read once a day', () => {
  for (const [event, kept] of [['release-published', []], ['release-published', ['release']]]) {
    const { db, clock, pass } = install([`Event ${event}`]);
    db.kv('ghpoll:repos', JSON.stringify({ r: 'o/r' }));
    db.kv(`ghpoll:o/r ${event}`, JSON.stringify({ since: 0, etag: null, seen: kept }));
    pass(); clock.now += 30 * MIN;
    assert.deepEqual(pass(), [[1]]);
    checkEnded(db, 'G');
    clock.now += DAY;
    assert.deepEqual(pass(), kept.length ? [] : [[1]], kept.length ? 'a repository that releases is waited for' : 'no release at all: read daily');
  }
});

test('one merge wakes a proof once: the engine copy stored after the proof check does not wake it again', () => {
  const { db, clock, pass } = install(['Event pr-merged']);
  clock.now += MIN;
  db.addEvent({ key: 'gh:merged', source: 'github', type: 'pr.merged', ticket: 'G-1', payload: { number: 5 } });
  assert.deepEqual(pass(), [[1]], 'the github copy wakes it');
  checkEnded(db, 'G');
  db.markLine('G', 1, { state: 'unmet', count: 0, needed: 1, reason: 'checked', since: T0 });
  clock.now += MIN;
  db.addEvent({ key: 'engine:merged:r:1', source: 'engine', type: 'pr.merged', ticket: 'G-1', payload: { number: 5 } });
  clock.now += MIN;
  assert.deepEqual(pass(), [], 'the engine copy of the same merge is not due again');
  assert.ok(db.event('engine:merged:r:1'), 'the engine copy is still stored for the merge waits');
});

test('the next check says its phase: queued, held on its reason, then running since its run started', () => {
  const { db, clock, pass } = install(['Clock every 2 hours']);
  const next = () => nextCheckOf(db, 'G', db.lines('G')[0]);
  pass(); clock.now += 3 * HOUR; pass();
  const at = clock.now;
  assert.deepEqual(next(), { kind: 'running', at, phase: 'queued' });
  clock.now += HELD_AFTER + MIN;
  db.kv(`${HELD_ON}G`, 'its work stream has no slot');
  assert.deepEqual(next(), { kind: 'running', at, holds: 'waits: its work stream has no slot', phase: 'held' });
  checkStarted(db, 'G', 'G#proof-1');
  const started = clock.now;
  clock.now += MIN;
  assert.deepEqual(next(), { kind: 'running', at, phase: 'running', started });
  checkStarted(db, 'G', 'G#proof-1', { quiet: true });
  assert.equal(next().started, started, 'the same run keeps its start time');
  checkStarted(db, 'G', 'G#proof-2');
  assert.equal(next().started, clock.now, 'a new run starts its own');
  checkEnded(db, 'G');
  askCheck(db, 'G', 1);
  assert.equal(next().phase, 'queued', 'a check the owner asked for waits for the next tick');
});
