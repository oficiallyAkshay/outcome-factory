// A proof is counted beside its build tickets (owner, 2026-12-24): an open ticket never stops, hides or restarts the count. Only a
// judged-text proof on a clock faster than a day is not read while one is open, because each of its reads pays for an agent. A met
// proof waits at the close gate until no build ticket under the line is open and one good reading came after the last merge; a bad
// reading sets the count to 0, also while it waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proofLooks, proveLines } from '../src/proof-watch.mjs';
import { lockOn } from '../src/proof-look.mjs';
import { scheduleProofs, tellStuckProofs } from '../src/proof-schedule.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { locksReads, proofState } from '../src/proof-typed.mjs';
import { typedProof } from './fixtures/proof.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 24, 15);
const BODY = '## Done when\n- Free disk stays above 50 GB for 2 hours [disk]\n- Ship the cleaner';
const disk = (window, every = 5) => ({ target: { comparison: '>=', number: 50, unit: 'GB' }, window, trigger: { type: 'clock', every, unit: 'minutes' },
  source: { type: 'command', command: 'echo 80', select: 'number' }, readOn: 'engine Mac' });
const TWO_HOURS = { count: 2, unit: 'hours', reason: 'the disk must stay free' };

function world(proof) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Disk goal', body: BODY });
  db.setTypedProof('G', 1, proof);
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const build = (db, id) => db.upsertTicket({ id, source: 's', parent: 'G', job: 'build', intent: 'open', title: `Build ${id}`, line: 1 });
const finish = (db, id) => db.upsertTicket({ id, source: 's', intent: 'closed' });
const line1 = db => db.lines('G')[0];
// One tick: the tracker's tick marks the lines, the scheduler takes what is due and, when line 1 is, a proof check reads `value`.
async function tick(db, adapters, value) {
  await proofLooks(db, adapters);
  const due = scheduleProofs(db);
  if (!due.some(d => d.lines.includes(1))) return false;
  await countProofs(db, `G#${db.now()}`, db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value }] } }, adapters);
  return true;
}

test('a 2-hour window on a 5-minute clock is met 2 hours after its first good reading, with a ticket filed, merged and closed inside it', async () => {
  const { db, clock, adapters } = world(disk(TWO_HOURS));
  let first = null;
  for (let m = 0; m <= 130; m += 5) {
    clock.now = T0 + m * MIN;
    if (m === 30) build(db, 'FIX');
    if (m === 60) finish(db, 'FIX');
    const read = await tick(db, adapters, 80);
    if (read && first == null) first = m;
    if (first != null && m < first + 120) assert.equal(line1(db).state, 'open', `not met at minute ${m}, before its window ran`);
    if (first != null && m === first + 120) assert.equal(line1(db).state, 'met', 'met 2 hours after the first good reading');
  }
  assert.notEqual(first, null, 'the proof was read');
  assert.equal(db.checkIns('G', 1).filter(c => c.made >= T0 + 30 * MIN && c.made <= T0 + 60 * MIN).length > 0, true, 'it was read while the ticket was open');
  assert.equal(line1(db).mark.since, T0 + first * MIN, 'the count began at the first reading and never restarted');
});

test('a met proof waits at the gate while a ticket is open, and closes after one good reading made after the last merge', async () => {
  const { db, clock, adapters } = world(disk({ count: 30, unit: 'minutes', reason: 'x' }));
  build(db, 'FIX');
  for (let m = 0; m <= 40; m += 5) { clock.now = T0 + m * MIN; await tick(db, adapters, 80); }
  assert.equal(line1(db).mark.state, 'waiting', 'its run is long enough, but the gate is shut');
  assert.match(line1(db).mark.reason, /build ticket/, 'the reason names the ticket it waits for');
  assert.equal(line1(db).state, 'open', 'its ticket holds the line open');
  assert.deepEqual([lockOn(db, 'G', line1(db)).locked, lockOn(db, 'G', line1(db)).waitsFor, lockOn(db, 'G', line1(db)).open], [false, 1, 1]);
  clock.now = T0 + 42 * MIN;
  finish(db, 'FIX');
  await proveLines(db, 'G');
  assert.equal(line1(db).state, 'open', 'no reading came after the merge yet');
  assert.match(line1(db).mark.reason, /good reading after/, 'the reason names the reading it waits for');
  clock.now = T0 + 50 * MIN;
  await tick(db, adapters, 80);
  assert.equal(line1(db).state, 'met', 'one good reading after the merge closes it');
});

test('a bad reading sets the count to 0, also while the proof is met and waits for a ticket', async () => {
  const { db, clock, adapters } = world(disk({ count: 60, unit: 'minutes', reason: 'x' }));
  build(db, 'FIX');
  const step = async (m, v) => { clock.now = T0 + m * MIN; await tick(db, adapters, v); };
  for (let m = 0; m <= 70; m += 5) await step(m, 80);
  assert.equal(line1(db).mark.state, 'waiting', 'its run is long enough and waits for its ticket');
  assert.equal(line1(db).mark.lock, 1);
  await step(75, 10);
  assert.doesNotMatch(line1(db).mark.reason, /build ticket/, 'the miss sets the count to 0, so it no longer waits only for its ticket');
  for (let m = 80; m <= 135; m += 5) { await step(m, 80); assert.notEqual(line1(db).mark.state, 'met', `minute ${m}: the run restarted after the miss`); }
  await step(145, 80);
  assert.match(line1(db).mark.reason, /build ticket/, 'an hour after the first good reading since the miss it is met again and waits for its ticket');
  clock.now = T0 + 150 * MIN; finish(db, 'FIX'); await proveLines(db, 'G');
  await step(155, 80);
  assert.equal(line1(db).state, 'met');
});

test('proofState judges the run that stands now: a miss after a long enough run sets it back', () => {
  const p = { target: { comparison: '>=', number: 1, unit: 'count' }, window: { count: 1, unit: 'hours', reason: 'x' } };
  const ins = [[0, 5], [30, 5], [60, 5], [65, 0]].map(([m, value]) => ({ value, made: m * MIN }));
  assert.equal(proofState(p, ins.slice(0, 3), 70 * MIN).state, 'met');
  assert.equal(proofState(p, ins, 70 * MIN).state, 'waiting');
});

test('a judged-text proof on a clock faster than a day starts no agent while a ticket under its line is open', async () => {
  const { db, clock } = world(typedProof({ trigger: { type: 'clock', every: 5, unit: 'minutes' } }));
  scheduleProofs(db);
  build(db, 'FIX');
  assert.equal(lockOn(db, 'G', line1(db)).locked, true);
  for (let i = 1; i <= 24; i++) { clock.now = T0 + i * 5 * MIN; assert.deepEqual(scheduleProofs(db), [], 'no read while the ticket is open'); }
  finish(db, 'FIX');
  clock.now += 5 * MIN;
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]], 'read again once no ticket is open');
});

test('locksReads: only a judged-text proof faster than a day; every typed source and a daily clock are read through tickets', () => {
  assert.equal(locksReads(typedProof({ trigger: { type: 'clock', every: 5, unit: 'minutes' } })), true);
  assert.equal(locksReads(typedProof({ trigger: { type: 'clock', every: 1, unit: 'days' } })), false);
  assert.equal(locksReads(typedProof({ trigger: { type: 'clock', at: '09:00' } })), false);
  assert.equal(locksReads(disk(null)), false);
  assert.equal(locksReads({ ...disk(null), source: { type: 'web-page', url: 'https://example.com', read: 'n', select: 'field:count' } }), false);
});

test('the stuck-proof alarm skips a line with an open build ticket', async () => {
  const { db, clock } = world({ ...disk(null), trigger: { type: 'event', event: 'ci-finished' } });
  scheduleProofs(db);
  clock.now = T0 + 4 * 24 * HOUR;
  tellStuckProofs(db);
  assert.match(db.alarms().find(a => a.key === 'proofs-stuck')?.text ?? '', /G line 1/, 'with no ticket the proof is named');
  build(db, 'FIX');
  tellStuckProofs(db);
  assert.equal(db.alarms().find(a => a.key === 'proofs-stuck'), undefined, 'with a ticket open it is not');
});

// The proof's own fix: filed by the proof check, known by its filing record, never by its words.
const ownFix = (db, id) => db.kv('proofwhy:open:G:#1', id);

test('a met proof with only its own fix ticket open closes the line', async () => {
  const { db, clock, adapters } = world(disk({ count: 30, unit: 'minutes', reason: 'x' }));
  build(db, 'OWN'); ownFix(db, 'OWN');
  for (let m = 0; m <= 40; m += 5) { clock.now = T0 + m * MIN; await tick(db, adapters, 80); }
  assert.equal(line1(db).state, 'met', 'the fix the proof check filed never holds its line');
  assert.equal(db.ticket('OWN').intent, 'open', 'the fix goes on');
});

test('an original build ticket holds the line open even when the proof also has its own fix open', async () => {
  const { db, clock, adapters } = world(disk({ count: 30, unit: 'minutes', reason: 'x' }));
  build(db, 'OWN'); ownFix(db, 'OWN'); build(db, 'ORIG');
  for (let m = 0; m <= 40; m += 5) { clock.now = T0 + m * MIN; await tick(db, adapters, 80); }
  assert.equal(line1(db).state, 'open');
  assert.equal(lockOn(db, 'G', line1(db)).holding, 1);
  clock.now = T0 + 42 * MIN; finish(db, 'ORIG');
  clock.now = T0 + 45 * MIN; await tick(db, adapters, 80);
  assert.equal(line1(db).state, 'met', 'closes at the first good reading after the ticket is done');
});

test('a proof on a daily clock is read within one tick of the last ticket being done', async () => {
  const { db, clock, adapters } = world(disk(null, 1));
  db.setTypedProof('G', 1, { ...disk(null), trigger: { type: 'clock', every: 1, unit: 'days' } });
  build(db, 'FIX');
  let read = false;
  for (let m = 0; m <= 200 && !read; m += 5) { clock.now = T0 + m * MIN; read = await tick(db, adapters, 10); }
  assert.equal(read, true, 'the first reading');
  clock.now += 3 * HOUR;
  assert.equal(await tick(db, adapters, 10), false, 'not read again before its day is out');
  clock.now += MIN; finish(db, 'FIX');
  await proveLines(db, 'G');
  assert.deepEqual(scheduleProofs(db).map(d => d.lines), [[1]], 'read at once, not a day later');
});

test('the mark keeps when the last ticket was done, grows only with the done count, and survives an edit of the window', async () => {
  const { db, clock, adapters } = world(disk(TWO_HOURS));
  build(db, 'A'); build(db, 'B');
  await proveLines(db, 'G');
  clock.now = T0 + MIN; finish(db, 'A'); await proveLines(db, 'G');
  assert.equal(line1(db).mark.merged, T0 + MIN);
  clock.now = T0 + 5 * MIN; await proveLines(db, 'G');
  assert.equal(line1(db).mark.merged, T0 + MIN, 'unchanged while the count does not grow');
  db.upsertTicket({ id: 'B', source: 's', intent: 'cancelled' });
  clock.now = T0 + 6 * MIN; await proveLines(db, 'G');
  assert.equal(line1(db).mark.merged, T0 + MIN, 'a cancelled ticket is no merge');
  db.setTypedProof('G', 1, disk({ count: 3, unit: 'hours', reason: 'x' }));
  assert.equal(line1(db).mark.merged, T0 + MIN, 'an edit of the window keeps it');
  db.setTypedProof('G', 1, { ...disk(TWO_HOURS), target: { comparison: '>=', number: 20, unit: 'GB' } });
  assert.equal(line1(db).mark.merged, T0 + MIN, 'an edit of the target keeps it');
});
