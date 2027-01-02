// The lock (src/proof-typed.mjs lockOf, src/proof-look.mjs lockOn): a proof is locked while any build ticket under its line is open.
// A locked proof is never due and takes no check-in; it unlocks when the last ticket under the line is done, and its count starts
// from that moment; a ticket filed under the line later locks it again. The line's record carries the lock and the count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines, proofLooks } from '../src/proof-watch.mjs';
import { lockOn } from '../src/proof-look.mjs';
import { scheduleProofs } from '../src/proof-schedule.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { lockOf } from '../src/proof-typed.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15);
const BODY = '## Done when\n- Post 20 has 3 readings [post-reads]\n- Ship the editor';

function world() {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: lines with no proof (src/line-proof.mjs) */, intent: 'open', title: 'Desk goal', body: BODY });
  db.setTypedProof('G', 1, typedProof({ target: { comparison: '>=', number: 3, unit: 'count' } }));
  db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: T0, value: '0', method: 'desk' }]);
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const build = (db, id, line = 1) => db.upsertTicket({ id, source: 's', parent: 'G', job: 'build', intent: 'open', title: `Build ${id}`, line });
const finish = (db, id) => db.upsertTicket({ id, source: 's', intent: 'closed' });
const line1 = db => db.lines('G')[0];
const record = db => ({ ...lockOn(db, 'G', line1(db)), state: line1(db).mark?.state });
// A proof check of line 1 whose session read `value`.
const check = (db, value, adapters) => countProofs(db, 'G#proof-1', db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value }] } }, adapters);

test('lockOf counts the open build tickets under the line, never closed ones, other lines, non-build tickets or the excepted ids', () => {
  const k = (id, line, stage, intent, more = {}) => ({ id, line, stage, intent, job: 'build', ...more });
  const kids = [k('A', [1], 'todo', 'open'), k('B', [1, 2], 'doing', 'open'), k('C', [1], 'done', 'closed'), k('D', [2], 'todo', 'open'),
    k('E', 1, 'todo', 'cancelled'), k('F', null, 'todo', 'open'), k('S', 1, 'done', 'open'),
    k('W', [1], 'todo', 'open', { job: null }), k('O', [1], 'todo', 'open', { job: 'review' }), k('Q', [1], 'todo', 'open', { kind: 'gate' })];
  assert.deepEqual(lockOf(kids, 1), { locked: true, waitsFor: 2 }, 'A and B: a watcher with no job, an outcome and a gate never lock');
  assert.deepEqual(lockOf(kids, 1, new Set(['A', 'B'])), { locked: false, waitsFor: 0 });
  assert.deepEqual(lockOf(kids, 3), { locked: false, waitsFor: 0 });
  assert.deepEqual(lockOf([], 1), { locked: false, waitsFor: 0 });
});

test('a build ticket filed under a fixes outcome on the line locks it too', () => {
  const { db } = world();
  db.upsertTicket({ id: 'F', source: 's', parent: 'G', job: 'review', intent: 'open', title: 'Fixes', line: 1 });
  assert.equal(lockOn(db, 'G', line1(db)).locked, false);
  db.upsertTicket({ id: 'D', source: 's', parent: 'F', job: 'build', intent: 'open', title: 'Build D', line: 3 });
  assert.deepEqual(lockOn(db, 'G', line1(db)), { locked: true, waitsFor: 1, open: 1, holding: 1 });
  finish(db, 'D');
  assert.equal(lockOn(db, 'G', line1(db)).locked, false);
});

test('a line with no build tickets under it is unlocked at once', async () => {
  const { db, clock, adapters } = world();
  build(db, 'X', 2);
  assert.deepEqual(lockOn(db, 'G', line1(db)), { locked: false, waitsFor: 0, open: 0, holding: 0 }, 'a ticket under another line does not lock it');
  scheduleProofs(db);
  clock.now = T0 + HOUR;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]], 'its proof is due on its clock');
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.lock, undefined);
  assert.equal(record(db).locked, false);
  assert.equal(record(db).waitsFor, 0);
});

test('a proof is locked while a build ticket under its line is open: never due, and it takes no check-in', async () => {
  const { db, clock, adapters } = world();
  build(db, 'B1'); build(db, 'B2');
  await proveLines(db, 'G', adapters);
  const m = line1(db).mark;
  assert.equal(m.lock, 2, 'the mark carries the count of tickets it waits for');
  assert.equal(m.state, 'locked');
  assert.match(m.reason, /waits for 2 build tickets under it to be done/);
  assert.deepEqual(scheduleProofs(db), [], 'a locked proof is never due');
  const r = record(db);
  assert.equal(r.locked, true, 'the line record gives the lock');
  assert.equal(r.waitsFor, 2, 'and the count');
  assert.equal(r.state, 'locked');
  await check(db, 5, adapters);
  assert.equal(db.checkIns('G', 1).length, 0, 'a check that read while locked stores no check-in');
  clock.now = T0 + 5 * HOUR;
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.state, 'locked', 'a locked line stays locked');
  assert.equal(db.children('G').filter(c => /^Fix:/.test(c.title)).length, 0, 'and files no repair ticket');
});

test('the proof unlocks when the last build ticket is done, and its count starts from that moment', async () => {
  const { db, clock, adapters } = world();
  scheduleProofs(db);
  build(db, 'B1'); build(db, 'B2');
  await proveLines(db, 'G', adapters);
  db.addCheckIns('G', 1, [{ value: 1, made: T0 + MIN }]);
  clock.now = T0 + HOUR;
  finish(db, 'B1');
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.lock, 1, 'one ticket still open: still locked');
  clock.now = T0 + 2 * HOUR;
  finish(db, 'B2');
  await proveLines(db, 'G', adapters);
  const m = line1(db).mark;
  assert.equal(m.lock, undefined, 'unlocked');
  assert.equal(m.since, T0, 'an open ticket never restarts the count: it began when the line was first watched');
  assert.equal(m.from, undefined, 'and no stored check-in is set aside');
  assert.equal(m.state, 'waiting');
  clock.now = T0 + 3 * HOUR;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]], 'its clock ran on through the tickets, so it is due');
  assert.deepEqual([record(db).locked, record(db).waitsFor], [false, 0]);
});

test('a build ticket filed under the line later locks the proof again until it is done', async () => {
  const { db, clock, adapters } = world();
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.lock, undefined);
  clock.now = T0 + HOUR;
  build(db, 'LATE');
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.lock, 1, 'locked again');
  assert.deepEqual(scheduleProofs(db), []);
  assert.deepEqual([record(db).locked, record(db).waitsFor], [true, 1]);
  clock.now = T0 + 3 * HOUR;
  finish(db, 'LATE');
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.lock, undefined, 'unlocked when it is done');
  assert.equal(line1(db).mark.since, T0, 'the count never restarted');
});

test('an unlocked proof is marked waiting for as long as it takes, and met by a check-in that meets its target', async () => {
  const { db, clock, adapters } = world();
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.state, 'waiting');
  db.addCheckIns('G', 1, [{ value: 2, made: T0 + MIN }]);
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.state, 'waiting', '2 is short of 3');
  assert.equal(line1(db).due, null, 'its words give no date');
  clock.now = T0 + 400 * 24 * HOUR;
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.state, 'waiting', 'no date ends the wait');
  db.addCheckIns('G', 1, [{ value: 3, made: clock.now }]);
  await proveLines(db, 'G', adapters);
  assert.equal(line1(db).mark.state, 'met', 'a check-in that meets the target meets it, however late');
});

test('a met line a new ticket opens again forgets the old mark: the old readings never count again', async () => {
  const { db, clock, adapters } = world();
  await check(db, 3, adapters);
  assert.equal(line1(db).state, 'met');
  clock.now += HOUR;
  build(db, 'X');
  await proveLines(db, 'G');
  assert.equal(line1(db).state, 'open', 'the new ticket opens the line');
  assert.deepEqual(record(db), { locked: true, waitsFor: 1, open: 1, holding: 1, state: 'locked' });
  finish(db, 'X');
  await proveLines(db, 'G');
  assert.notEqual(line1(db).mark.state, 'met', 'it waits for a new reading');
  scheduleProofs(db);
  clock.now += 6 * HOUR;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]], 'and is checked again');
});

test('an opened line with a stale met mark is marked again on the tick, though no line of its outcome waits', async () => {
  const { db, clock } = world();
  build(db, 'X');
  db.judgeLines('G', 'r1', [1, 2].map(line => ({ line, state: line === 1 ? 'open' : 'met' })));
  db.markLine('G', 1, { state: 'met', reason: 'stale', since: clock.now });
  await proofLooks(db);
  assert.equal(line1(db).mark.state, 'locked');
});
