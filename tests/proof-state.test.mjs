// A proof line's state is decided by one pure function of its spec, its samples and the time (src/proof.mjs lineState).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProof, lineState, graceOf, STATES } from '../src/proof.mjs';

const DAY = 86_400_000, HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 18, 9);
const spec = row => readProof(`Line [l]\n  Proof: ${row}`).proof;
const at = (d, value) => ({ made: T0 + d * DAY, value, source: 'report' });
const unread = d => ({ made: T0 + d * DAY, unread: true, reason: 'the file is missing', value: null });
const state = (p, samples, now, opts) => lineState(p, samples, T0 + now * DAY, opts)?.state;

const hold = spec('Hold = 0; 3 days; daily report; Clock daily 09:00');
const match = spec('Match = 0 rows; 2 days; job-change snapshot; Clock daily 06:00');
const reach = spec('Reach >= 90 %; 7 days; sampled threads; Clock daily 07:00');
const happen = spec('Happen >= 1; 1 days; switch log; Event switch.ran');
const holdEvent = spec('Hold = 0; 2 days; webhook check; Event sync.done');

test('a line with no proof has no proof state, and an unreadable Proof row is never met', () => {
  assert.equal(lineState(null, [at(0, 0)], T0), null);
  const bad = lineState({ reason: 'the kind "Keep" is not one of Hold, Reach, Match, Happen' }, [at(0, 0)], T0);
  assert.equal(bad.state, 'needs proof');
  assert.match(bad.reason, /cannot be read/);
});

test('Hold: needs proof, checking, met, failed and late', () => {
  assert.deepEqual(lineState(hold, [], T0), { state: 'needs proof', count: 0, needed: 3, reason: '0 of 3 readings in a row' });
  assert.equal(state(hold, [at(0, 0), at(1, 0)], 1.1), 'needs proof');
  assert.equal(state(hold, [at(0, 0), at(1, 0)], 1.1, { checking: true }), 'checking');
  assert.equal(state(hold, [at(0, 0), at(1, 0), at(2, 0)], 2.1), 'met');
  assert.equal(state(hold, [at(0, 0), at(1, 2)], 1.1), 'failed');
  // A miss restarts the count: two more passes are not yet three in a row.
  assert.equal(lineState(hold, [at(0, 0), at(1, 2), at(2, 0), at(3, 0)], T0 + 3.1 * DAY).count, 2);
  assert.equal(state(hold, [at(0, 0), at(1, 2), at(2, 0), at(3, 0), at(4, 0)], 4.1), 'met');
  assert.equal(state(hold, [at(0, 0)], 1 + 1 / 96), 'needs proof', 'inside the grace time');
  assert.equal(state(hold, [at(0, 0)], 1.1), 'late');
  assert.equal(state(hold, [], 1.1, { since: T0 }), 'late', 'no reading at all after counting began');
  // Readings arrive out of order (a look after a pause): the count goes by the time each proof was made.
  assert.equal(state(hold, [at(2, 0), at(0, 0), at(1, 0)], 2.1), 'met');
});

test('Match: needs proof, checking, met, failed and late', () => {
  assert.equal(lineState(match, [at(0, 0)], T0 + HOUR).needed, 2);
  assert.equal(state(match, [at(0, 0)], 0.1), 'needs proof');
  assert.equal(state(match, [at(0, 0)], 0.1, { checking: true }), 'checking');
  assert.equal(state(match, [at(0, 0), at(1, 0)], 1.1), 'met');
  assert.equal(state(match, [at(0, 0), at(1, 4)], 1.1), 'failed');
  assert.equal(state(match, [at(0, 0)], 1.5), 'late');
});

test('Reach: needs proof, checking, met and late; it has no deadline and never fails for time', () => {
  assert.equal(state(reach, [at(0, 80)], 0.1), 'needs proof', 'a reading short of the target is progress, not a failure');
  assert.equal(state(reach, [at(0, 80)], 0.1, { checking: true }), 'checking');
  assert.equal(state(reach, [at(0, 80), at(1, 85), at(2, 91)], 2.1), 'met');
  assert.equal(state(reach, [0, 1, 2, 3, 4, 5, 6, 7].map(d => at(d, 80)), 7.1), 'needs proof', 'an older row\'s window is read and dropped');
  assert.equal(state(reach, Array.from({ length: 31 }, (_, d) => at(d, 80)), 30.1), 'needs proof', 'a month of short readings is progress, not a failure');
  assert.equal(state(reach, [...Array.from({ length: 31 }, (_, d) => at(d, 80)), at(31, 90)], 31.1), 'met', 'met the first time a reading shows it');
  assert.equal(state(reach, [at(0, 80)], 1.5), 'late');
});

test('the grace before a Clock line is late is a fifth of its period, at most 30 minutes', () => {
  const MIN = 60_000, five = spec('Happen >= 1 report; report on the outcome; Clock every 5 minutes');
  const r = { made: T0, value: 0, source: 'report', got: T0 };
  assert.equal(graceOf(five), MIN, 'every 5 minutes: 1 minute');
  assert.equal(graceOf(hold), 30 * MIN, 'daily: capped at 30 minutes');
  assert.equal(graceOf(spec('Hold = 0; 3 days; disk; Clock every 1 hours')), 12 * MIN);
  assert.equal(lineState(five, [r], T0 + 5.9 * MIN).state, 'needs proof', 'inside 6 minutes');
  assert.equal(lineState(five, [r], T0 + 6.1 * MIN).state, 'late', 'late after 6 minutes, not 35');
});

test('a Clock line is late from the last look that returned a reading, not from when its proof was made', () => {
  const old = { ...at(-5, 1), got: T0 }; // read today, its proof made 5 days ago
  assert.equal(state(reach, [old], 0.5), 'needs proof', 'the look today read the source: no reading is missing');
  assert.equal(state(reach, [old], 1.5), 'late', 'with no look since, it is late a period later');
  assert.equal(state(reach, [{ ...old, got: undefined }], 0.5), 'late', 'with no look time, its proof time counts');
});

test('Happen: needs proof, checking, met and late, never failed', () => {
  assert.equal(state(happen, [], 0), 'needs proof');
  assert.equal(state(happen, [at(0, 0)], 5), 'needs proof', 'not yet happened is not a failure');
  assert.equal(state(happen, [at(0, 0)], 0.1, { checking: true }), 'checking');
  assert.equal(state(happen, [at(0, 0), at(1, 1)], 1.1), 'met');
  assert.equal(state(happen, [at(0, 0), unread(1)], 1.1), 'late', 'the event came and its source could not be read');
  for (const now of [0.1, 3, 30]) assert.notEqual(state(happen, [at(0, 0), unread(1)], now + 1), 'failed');
});

test('Hold on an Event trigger is met when its passing readings cover the window', () => {
  assert.equal(lineState(holdEvent, [at(0, 0), at(1, 0)], T0 + 1.1 * DAY).needed, null);
  assert.equal(state(holdEvent, [at(0, 0), at(1, 0)], 1.1), 'needs proof');
  assert.equal(state(holdEvent, [at(0, 0), at(1, 0), at(2, 0)], 2.1), 'met');
  assert.equal(state(holdEvent, [at(0, 0), at(1, 3)], 1.1), 'failed');
});

test('unread samples give late and never failed', () => {
  const gaps = [unread(1), unread(2), unread(3)];
  assert.equal(state(hold, [at(0, 0), ...gaps], 3.1), 'late');
  assert.equal(state(hold, gaps, 3.1, { since: T0 }), 'late');
  assert.equal(state(match, [at(0, 0), unread(1)], 1.5), 'late');
  assert.equal(state(reach, [unread(0), unread(5), unread(9)], 9.1, { since: T0 }), 'late', 'no read sample: the Reach window has not started');
  // A sample with no number is a missing reading too.
  assert.equal(state(hold, [at(0, 0), { made: T0 + DAY, value: 'n/a' }], 1.5), 'late');
  // Across every kind and time, an unread sample never fails a line.
  for (const p of [hold, match, reach, happen, holdEvent]) {
    for (let now = 0; now <= 20; now += 0.5) assert.notEqual(state(p, [unread(0), unread(now)], now, { since: T0 }), 'failed', `${p.kind} at day ${now}`);
  }
  // Unread samples neither break nor extend a run: the passes on each side still count in a row.
  assert.equal(state(hold, [at(0, 0), unread(1), at(1.5, 0), at(2, 0)], 2.1), 'met');
});

test('a paused engine counts nothing late', () => {
  assert.equal(state(hold, [at(0, 0), unread(1)], 5, { paused: true }), 'needs proof');
  assert.equal(state(happen, [at(0, 0), unread(1)], 1.1, { paused: true }), 'needs proof');
});

test('a review answer of met on a proof line does not change the line state', () => {
  // The review answers met and sends readings that do not meet the rule; the extra fields it sends are not read.
  const answer = { line: 1, result: 'met', state: 'met', value: 'met', evidence: 'the report looks good' };
  const samples = [{ ...at(0, 0), ...answer, value: 0 }, { ...at(1, 0), ...answer, value: 0 }];
  const before = lineState(hold, samples.map(({ made, value, source }) => ({ made, value, source })), T0 + 1.1 * DAY);
  const after = lineState(hold, samples, T0 + 1.1 * DAY, { result: 'met', met: true, state: 'met' });
  assert.equal(before.state, 'needs proof');
  assert.deepEqual(after, before);
  // A reading whose value is the word met is not a number: it is a missing reading, never a pass.
  assert.equal(state(happen, [{ made: T0, value: 'met' }], 0.1), 'needs proof');
  assert.equal(state(hold, [at(0, 0), { made: T0 + DAY, value: true }, { made: T0 + 2 * DAY, value: 'met' }], 2.1), 'late');
});

test('it changes no data: the spec and the samples are left as they were', () => {
  const samples = [at(2, 0), at(0, 0), at(1, 0)], copy = structuredClone(samples), p = structuredClone(hold);
  assert.equal(lineState(hold, samples, T0 + 2.1 * DAY).state, 'met');
  assert.deepEqual(samples, copy);
  assert.deepEqual(hold, p);
  assert.deepEqual(STATES, ['needs proof', 'checking', 'met', 'failed', 'late']);
});

test('Hold and Match: a miss before the target ever held is not yet held, never failed', () => {
  const ship = spec('Hold = 1 new brand live; 7 days; live home page; Clock daily 09:00');
  const s = lineState(ship, [at(0, 0), at(1, 0)], T0 + 1.1 * DAY);
  assert.equal(s.state, 'needs proof', 'nothing shipped yet: no failure');
  assert.match(s.reason, /^not held yet: the reading made .* gave 0, not = 1$/);
  assert.equal(state(match, [at(0, 4)], 0.1), 'needs proof');
  assert.equal(state(ship, [at(0, 0), at(1, 1), at(2, 0)], 2.1), 'failed', 'once it held, a miss fails');
  assert.equal(state(ship, [at(0, 0)], 1.1), 'late', 'a missing reading is still late');
});
