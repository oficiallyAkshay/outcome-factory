// The proof wake (src/proof-schedule.mjs wakeDue): a ticket under a line that goes done wakes the line's proof once, also while another
// ticket under it is open. The read never moves the proof's own clock, a red read reaches the why step, and a read that finds the
// data not landed yet is pending (src/proof-code-read.mjs readByCode): no fix, no reset of a streak, never a pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines } from '../src/proof-watch.mjs';
import { scheduleProofs, dueProofs, nextCheckOf, checkFailed } from '../src/proof-schedule.mjs';
import { readDue, countProofs } from '../src/proof-read.mjs';
import { readByCode } from '../src/proof-code-read.mjs';
import { countedOf, proofState, notLanded, NOT_LANDED } from '../src/proof-typed.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 26, 15);
const BODY = '## Done when\n- At least 3 records are written [records]\n- Ship the writer';
// Records written, read every 6 hours by a command on the engine's Mac that prints JSON.
const RECORDS = { target: { comparison: '>=', number: 3, unit: 'count' }, window: null, trigger: { type: 'clock', every: 6, unit: 'hours' },
  source: { type: 'command', command: 'records --json', read: 'the records written', select: 'field:count' }, readOn: 'engine Mac' };

function world() {
  const clock = { now: T0 }, said = { text: '{"count":1}' };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Records goal', body: BODY });
  db.setTypedProof('G', 1, RECORDS);
  return { db, clock, said, adapters: { tracker: local({ db }) } };
}
const build = (db, id) => db.upsertTicket({ id, source: 's', parent: 'G', job: 'build', intent: 'open', title: `Build ${id}`, line: 1 });
const finish = (db, id) => db.upsertTicket({ id, source: 's', intent: 'closed' });
const line1 = db => db.lines('G')[0];
// The scheduler's pass, then a proof check that reads line 1 by code, the command printing `said.text`.
async function read(w) {
  if (!scheduleProofs(w.db).some(d => d.lines.includes(1))) return null;
  const due = await readDue(w.db, w.db.ticket('G'), { sync: async () => null, ctx: { shell: async () => w.said.text } });
  return countProofs(w.db, `G#${w.db.now()}`, w.db.ticket('G'), { due }, w.adapters);
}
// A line read once on its first clock, then a ticket under it merged while another stays open.
async function merged() {
  const w = world();
  build(w.db, 'FIX'); build(w.db, 'OTHER');
  await proveLines(w.db, 'G');
  scheduleProofs(w.db);
  w.clock.now += 5 * MIN;
  assert.ok(await read(w), 'the first read, soon after the unlock');
  w.clock.now += MIN;
  finish(w.db, 'FIX');
  await proveLines(w.db, 'G');
  w.clock.now += MIN;
  return w;
}

test('a ticket done under a line wakes its proof once, while another ticket is open, and the clock keeps its time', async () => {
  const w = await merged();
  assert.equal(nextCheckOf(w.db, 'G', line1(w.db)).kind, 'due', 'due at once, not at its clock');
  const [d] = scheduleProofs(w.db);
  assert.deepEqual([d.lines, dueProofs(w.db)[0].wake, dueProofs(w.db)[0].extra], [[1], [1], [1]], 'a wake read, over and above the clock');
  await countProofs(w.db, 'G#w', w.db.ticket('G'), { due: await readDue(w.db, w.db.ticket('G'), { sync: async () => null, ctx: { shell: async () => w.said.text } }) }, w.adapters);
  w.clock.now += MIN;
  assert.equal(await read(w), null, 'one merge wakes the line once');
  assert.deepEqual(nextCheckOf(w.db, 'G', line1(w.db)), { kind: 'clock', at: T0 + 6 * HOUR }, 'its own clock is where it was');
});

test('a red wake read reaches the why step', async () => {
  const w = await merged();
  const { red } = await read(w);
  assert.deepEqual(red.map(r => [r.line, r.state, r.fixed]), [[1, 'missed after fix', ['FIX']]], 'an extra reading would have filed nothing');
});

test('a wake read that finds the field absent is pending: unread, no fix, no red, and the clock is not backed off', async () => {
  const w = await merged();
  w.said.text = '{}';
  const before = w.db.children('G').length;
  const r = await read(w);
  assert.deepEqual(r.red, [], 'not red');
  const c = w.db.checkIns('G', 1).at(-1);
  assert.deepEqual([c.unread, c.code], [true, 'source-pending']);
  assert.ok(c.reason.startsWith(NOT_LANDED), c.reason);
  assert.equal(notLanded(c), true, 'the stored check-in reads as not landed');
  assert.equal(w.db.children('G').length, before, 'no fix is filed');
  assert.deepEqual(nextCheckOf(w.db, 'G', line1(w.db)), { kind: 'clock', at: T0 + 6 * HOUR }, 'its own clock picks it up, with no back-off');
  finish(w.db, 'OTHER');
  await proveLines(w.db, 'G');
  w.clock.now += MIN;
  await read(w);
  assert.equal(w.db.children('G').length, before, 'a second pending wake files nothing either');
});

test('outside a wake read nothing changes: an absent field is unread and an empty match is 0', async () => {
  const ctx = { machine: 'engine Mac', shell: async () => '{}', read: async () => 'none here' };
  const field = { readOn: 'engine Mac', target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'command', command: 'x', select: 'field:count' } };
  const match = { readOn: 'engine Mac', target: { comparison: '>=', number: 1, unit: 'count' }, source: { type: 'file', path: '/x', read: 'r', select: 'match:^done' } };
  const plain = await readByCode(field, ctx);
  assert.equal(plain.unread, true);
  assert.equal(notLanded(plain), false);
  assert.equal((await readByCode(match, ctx)).value, 0);
  assert.equal(notLanded(await readByCode({ ...field, wake: true }, ctx)), true, 'the field is not there yet');
  assert.equal(notLanded(await readByCode({ ...match, wake: true }, ctx)), true, 'no line matches yet, and 0 misses the target');
  assert.equal((await readByCode({ ...match, wake: true, target: { comparison: '<=', number: 0, unit: 'count' } }, ctx)).value, 0, 'a nothing that meets the target stays a value');
  assert.equal((await readByCode({ ...field, wake: true }, { ...ctx, shell: async () => '{"count":0}' })).value, 0, 'a field that is there is read as it is');
});

test('a not-landed check-in resets no streak and counts for nothing', () => {
  const l = { proof: { ...RECORDS, window: { count: 1, unit: 'hours', reason: 'r' } }, mark: { from: 0 } };
  const ins = [{ value: 5, made: 10 * MIN }, { unread: true, code: 'source-pending', reason: `${NOT_LANDED}x`, made: 40 * MIN }, { value: 5, made: 75 * MIN }];
  assert.deepEqual(countedOf(l, ins), [ins[0], ins[2]], 'skipped as if it were not made');
  assert.equal(proofState(l.proof, countedOf(l, ins), 80 * MIN).state, 'met');
});

test('a wake check that read nothing is a wake read again on its retry', async () => {
  const w = await merged();
  scheduleProofs(w.db);
  checkFailed(w.db, dueProofs(w.db)[0]);
  w.clock.now += 1000;
  scheduleProofs(w.db);
  assert.deepEqual(dueProofs(w.db)[0].wake, [1]);
});
