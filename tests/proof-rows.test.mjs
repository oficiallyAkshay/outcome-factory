// A Done-when line's Proof and After rows: read from the line's text into data, or a reason the row cannot be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProof, readAfter } from '../src/proof.mjs';

const DAY = 86_400_000, HOUR = 3_600_000;
const line = row => `Card cache matches Google [cache-matches]\n      Three daily reports in a row.\n      ${row}`;

test('a line with no Proof row has no proof, and no After row names no parents', () => {
  assert.deepEqual(readProof('Ship the parser [ship]'), { proof: null });
  assert.deepEqual(readProof(''), { proof: null });
  assert.deepEqual(readProof(undefined), { proof: null });
  assert.deepEqual(readAfter('Ship the parser [ship]'), { after: [] });
});

test('one valid row of each kind and each trigger reads into the stated record', () => {
  const cases = [
    ['Proof: Hold = 0; 3 days; Sambandh daily report; Clock daily 09:00',
      { kind: 'Hold', comparison: '=', number: 0, unit: null, window: { count: 3, unit: 'day', ms: 3 * DAY },
        source: 'Sambandh daily report', trigger: { type: 'Clock', schedule: { every: 1, unit: 'day', at: '09:00', day: null } } }],
    ['Proof: Reach >= 10 users; 2 weeks; PostHog signups; Event signup.done',
      { kind: 'Reach', comparison: '>=', number: 10, unit: 'users', window: null,
        source: 'PostHog signups', trigger: { type: 'Event', event: 'signup.done' } }],
    ['Proof: Match <= 0.5 %; 1 day; cards against Google contacts; Clock weekly Sunday 08:30',
      { kind: 'Match', comparison: '<=', number: 0.5, unit: '%', window: { count: 1, unit: 'day', ms: DAY },
        source: 'cards against Google contacts', trigger: { type: 'Clock', schedule: { every: 7, unit: 'day', at: '08:30', day: 'Sunday' } } }],
    ['Proof: Happen > 0 runs; 12 hours; engine log; Clock every 6 hours',
      { kind: 'Happen', comparison: '>', number: 0, unit: 'runs', window: null,
        source: 'engine log', trigger: { type: 'Clock', schedule: { every: 6, unit: 'hour', at: null, day: null } } }],
    ['proof:  hold ≥ 3 ; 1 week ; nightly run ; event run-ended',
      { kind: 'Hold', comparison: '>=', number: 3, unit: null, window: { count: 1, unit: 'week', ms: 7 * DAY },
        source: 'nightly run', trigger: { type: 'Event', event: 'run-ended' } }],
    ['- Proof: Reach != 2; 30 minutes; queue depth; Clock every 15 minutes',
      { kind: 'Reach', comparison: '!=', number: 2, unit: null, window: null,
        source: 'queue depth', trigger: { type: 'Clock', schedule: { every: 15, unit: 'minute', at: null, day: null } } }],
    ['Proof: Happen >= 1 before-and-after report; the report ABC-12 posts on this outcome; Clock every 5 minutes',
      { kind: 'Happen', comparison: '>=', number: 1, unit: 'before-and-after report', window: null,
        source: 'the report ABC-12 posts on this outcome', trigger: { type: 'Clock', schedule: { every: 5, unit: 'minute', at: null, day: null } } }],
    ['Proof: Reach >= 15 merged PRs; GitHub state of the README pull requests; Event pr.merged',
      { kind: 'Reach', comparison: '>=', number: 15, unit: 'merged PRs', window: null,
        source: 'GitHub state of the README pull requests', trigger: { type: 'Event', event: 'pr.merged' } }],
    ['Proof: Hold >= 10 % free; 7 days; free space the df command reports on the dev Mac; Clock daily 04:00; Why: the cleanup runs weekly; a week shows one cycle',
      { kind: 'Hold', comparison: '>=', number: 10, unit: '% free', window: { count: 7, unit: 'day', ms: 7 * DAY },
        source: 'free space the df command reports on the dev Mac', trigger: { type: 'Clock', schedule: { every: 1, unit: 'day', at: '04:00', day: null } },
        why: 'the cleanup runs weekly; a week shows one cycle' }],
  ];
  for (const [row, proof] of cases) assert.deepEqual(readProof(line(row)), { proof }, row);
});

test('a Happen or Reach row has no deadline: three parts read, and an older row with a window still reads with none', () => {
  const now = readProof(line('Proof: Reach >= 15 merged PRs; GitHub pull requests; Clock every 5 minutes')).proof;
  const old = readProof(line('Proof: Reach >= 15 merged PRs; 30 days; GitHub pull requests; Clock every 5 minutes')).proof;
  assert.deepEqual(old, now);
  assert.equal(now.window, null);
  assert.match(readProof(line('Proof: Hold = 0; report; Clock every 1 hours')).reason, /4 parts: measure; window; source; trigger/, 'Hold keeps its window');
  assert.match(readProof(line('Proof: Happen >= 1; report')).reason, /3 parts: measure; source; trigger/);
  assert.match(readProof(line('Proof: Keep = 0; report; Clock every 1 hours')).reason, /kind/);
  assert.match(readProof(line('Proof: Hold = 0; 3 days; report; Clock every 1 hours; Why:')).reason, /Why/);
});

test('each malformed Proof row returns a reason and no record', () => {
  const bad = [
    ['Proof:', /empty/],
    ['Proof: Hold = 0; 3 days; report', /4 parts/],
    ['Proof: Hold = 0; 3 days; report; Clock daily 09:00; extra', /4 parts/],
    ['Proof: Keep = 0; 3 days; report; Clock daily 09:00', /kind/],
    ['Proof: Hold about 0; 3 days; report; Clock daily 09:00', /comparison/],
    ['Proof: Hold = many; 3 days; report; Clock daily 09:00', /number/],
    ['Proof: Hold =; 3 days; report; Clock daily 09:00', /number/],
    ['Proof: Hold = 0; soon; report; Clock daily 09:00', /window/],
    ['Proof: Hold = 0; 0 days; report; Clock daily 09:00', /window/],
    ['Proof: Hold = 0; 3 fortnights; report; Clock daily 09:00', /window/],
    ['Proof: Hold = 0; 3 days; ; Clock daily 09:00', /source/],
    ['Proof: Hold = 0; 3 days; report; Cron 0 9 * * *', /trigger/],
    ['Proof: Hold = 0; 3 days; report; Clock', /schedule/],
    ['Proof: Hold = 0; 3 days; report; Clock daily 25:00', /schedule/],
    ['Proof: Hold = 0; 3 days; report; Clock weekly Someday 09:00', /schedule/],
    ['Proof: Hold = 0; 3 days; report; Clock every 0 hours', /schedule/],
    ['Proof: Hold = 0; 3 days; report; Event', /event/],
    ['Proof: Hold = 0; 3 days; report; Event two words', /event/],
  ];
  for (const [row, why] of bad) {
    const got = readProof(line(row));
    assert.equal(got.proof, undefined, row);
    assert.match(got.reason, why, row);
  }
  const two = readProof(`${line('Proof: Hold = 0; 3 days; a; Event x')}\nProof: Reach > 1; 1 day; b; Event y`);
  assert.equal(two.proof, undefined);
  assert.match(two.reason, /2 Proof rows/);
});

test('an After row names one parent or several', () => {
  assert.deepEqual(readAfter(line('After: proof-is-written')), { after: ['proof-is-written'] });
  assert.deepEqual(readAfter(line('After: [proof-is-written], each-reading-is,  the-engine-decides')),
    { after: ['proof-is-written', 'each-reading-is', 'the-engine-decides'] });
  assert.deepEqual(readAfter(line('after: a1 b2')), { after: ['a1', 'b2'] });
});

test('each malformed After row returns a reason and no parents', () => {
  for (const [row, why] of [['After:', /empty/], ['After: Not A Key!', /key/], ['After: a, a', /twice/]]) {
    const got = readAfter(line(row));
    assert.equal(got.after, undefined, row);
    assert.match(got.reason, why, row);
  }
  const two = readAfter(`${line('After: a')}\nAfter: b`);
  assert.match(two.reason, /2 After rows/);
});
