// A live limit keeps being read while a fix under its line is open, and the readings count (owner, 2026-12-24): a met proof waits at
// the close gate for its tickets. Only a judged-text proof on a clock faster than a day is not read meanwhile. A command's miss after
// a fix under the line merged is red once for each merged fix (src/proof-typed.mjs redWhileOpen), so the next fix is filed without
// waiting for every other ticket under the line, and never one that repeats an open ticket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proveLines, proofLooks } from '../src/proof-watch.mjs';
import { scheduleProofs, nextCheckOf, checkEnded, dueProofs, checkFailed, RETRIES } from '../src/proof-schedule.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { explainRed } from '../src/proof-why.mjs';
import { redWhileOpen } from '../src/proof-typed.mjs';
import { local } from '../adapters/tracker/local.mjs';

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 11, 20, 15);
const BODY = '## Done when\n- Free disk stays above 50 GB [disk]\n- Ship the cleaner';
// Free disk in GB, read every 10 minutes by a command on the engine's Mac.
const DISK = { target: { comparison: '>=', number: 50, unit: 'GB' }, window: null, trigger: { type: 'clock', every: 10, unit: 'minutes' },
  source: { type: 'command', command: 'echo 12', select: 'number' }, readOn: 'engine Mac' };

function world(proof = DISK) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Disk goal', body: BODY });
  db.setTypedProof('G', 1, proof);
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const build = (db, id, title = `Build ${id}`) => db.upsertTicket({ id, source: 's', parent: 'G', job: 'build', intent: 'open', title, line: 1 });
const finish = (db, id) => db.upsertTicket({ id, source: 's', intent: 'closed' });
const line1 = db => db.lines('G')[0];
// The scheduler's pass, then the proof check reading line 1 as `value` (the run's count step).
async function read(db, value) {
  const due = scheduleProofs(db);
  if (!due.some(d => d.lines.includes(1))) return null;
  return countProofs(db, `G#${db.now()}`, db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value }] } }, {});
}

test('redWhileOpen: a Clock proof with a command source, or one that runs at most once a day; never an event proof', () => {
  assert.equal(redWhileOpen(DISK), true);
  assert.equal(redWhileOpen({ ...DISK, source: { type: 'web-page', url: 'https://example.com', read: 'n', select: 'field:count' } }), false, 'a model reads it every 10 minutes');
  assert.equal(redWhileOpen({ ...DISK, source: { type: 'web-page', url: 'https://example.com', read: 'n', select: 'field:count' }, trigger: { type: 'clock', every: 1, unit: 'days' } }), true, 'once a day');
  assert.equal(redWhileOpen({ ...DISK, source: { type: 'web-page', url: 'https://example.com', read: 'n', select: 'field:count' }, trigger: { type: 'clock', at: '09:00' } }), true, 'daily at a time');
  assert.equal(redWhileOpen({ ...DISK, trigger: { type: 'event', event: 'pr-merged' } }), false);
});

test('a proof with a command source is read on its clock while a ticket is open, and its line closes only once the ticket is done', async () => {
  const { db, clock } = world();
  build(db, 'B1');
  await proveLines(db, 'G');
  assert.equal(line1(db).mark.lock, 1);
  assert.equal(nextCheckOf(db, 'G', line1(db))?.kind, 'clock', 'its next check is on its clock, not null');
  assert.equal(await read(db, 12), null, 'not due before its clock time');
  clock.now += 10 * MIN;
  const r = await read(db, 12);
  assert.ok(r, 'due on its clock while locked');
  assert.deepEqual(db.checkIns('G', 1).map(x => x.value), [12], 'the check-in is stored');
  clock.now += 10 * MIN;
  const met = await read(db, 80);
  assert.deepEqual(met.met, [], 'a check-in that meets the target closes nothing while its ticket is open');
  assert.deepEqual(db.checkIns('G', 1).map(x => x.value), [12, 80]);
  assert.equal(line1(db).mark.state, 'waiting', 'its proof is met and waits at the gate for the ticket');
  assert.equal(line1(db).state, 'open', 'the line stays open');
  clock.now += MIN;
  finish(db, 'B1');
  await proveLines(db, 'G');
  assert.equal(line1(db).state, 'open', 'no good reading came after the merge yet');
  clock.now += 10 * MIN;
  assert.deepEqual((await read(db, 80)).met, [1], 'one good reading after the merge closes it');
});

test('a locked proof read by a model on a short clock still takes no check-in and is never due', async () => {
  const { db, clock } = world({ ...DISK, source: { type: 'judged-text', text: 'the free disk page', question: 'How much is free?' }, readOn: 'anywhere' });
  build(db, 'B1');
  await proveLines(db, 'G');
  assert.equal(nextCheckOf(db, 'G', line1(db)), null);
  clock.now += HOUR;
  assert.deepEqual(scheduleProofs(db), []);
  await countProofs(db, 'G#x', db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value: 3 }] } }, {});
  assert.equal(db.checkIns('G', 1).length, 0);
});

test('a miss after a fix under the line merged is red once per merged fix, while other tickets keep the line locked', async () => {
  const { db, clock } = world();
  build(db, 'FIX1'); build(db, 'OTHER', 'Move the logs off the disk');
  await proveLines(db, 'G');
  scheduleProofs(db);
  clock.now += 10 * MIN;
  assert.deepEqual((await read(db, 12)).red, [], 'no fix merged yet: not red');
  finish(db, 'FIX1');
  clock.now += 10 * MIN;
  const [red, ...more] = (await read(db, 14)).red;
  assert.equal(more.length, 0);
  assert.equal(red.state, 'missed after fix');
  assert.deepEqual(red.fixed, ['FIX1']);
  assert.deepEqual(red.open.map(t => [t.id, t.title]), [['OTHER', 'Move the logs off the disk']], 'the open tickets under the line go with it');
  assert.equal(line1(db).mark.lock, 1, 'OTHER still holds the line open');
  clock.now += 10 * MIN;
  assert.deepEqual((await read(db, 14)).red, [], 'the same merged fix makes it red only once');
  build(db, 'FIX2'); finish(db, 'FIX2');
  clock.now += 10 * MIN;
  assert.deepEqual((await read(db, 60)).red, [], 'a check-in that meets the target is not red');
  clock.now += 10 * MIN;
  assert.deepEqual((await read(db, 15)).red.map(r => r.fixed), [['FIX2']], 'a later merged fix makes a later miss red again');
});

test('the next fix is filed under the line, and never one that repeats an open ticket', async () => {
  const { db, clock, adapters } = world();
  build(db, 'FIX1'); build(db, 'OTHER', 'Fix: move the logs off the disk');
  await proveLines(db, 'G');
  scheduleProofs(db);
  finish(db, 'FIX1');
  clock.now += 10 * MIN;
  const { red } = await read(db, 12);
  const pick = title => ({ why: [{ line: 1, pick: 'work', reason: 'the logs still fill the disk', read: ['OTHER'], gap: 'the build caches fill the disk', ticket: { title, body: 'The disk is full.\n\nDone when:\n- Free disk is above 50 GB' } }] });
  const repeat = await explainRed(db, 'G#a', db.ticket('G'), { count: { red }, why: pick('Move the logs off the disk') }, adapters, {}, 0);
  assert.equal(repeat.explained[0].filed, null, 'a title that repeats an open ticket files nothing');
  assert.match(db.entries('G', 'note').map(e => e.body.text).join('\n'), /OTHER is still open under the line, so nothing more is filed/);
  const fresh = await explainRed(db, 'G#b', db.ticket('G'), { count: { red }, why: pick('Clear the build caches') }, adapters, {}, 0);
  const id = fresh.explained[0].filed;
  assert.ok(id, 'the next fix is filed while OTHER is still open');
  assert.deepEqual([db.ticket(id).line].flat(), [1]);
  const again = await explainRed(db, 'G#c', db.ticket('G'), { count: { red }, why: pick('Clear the temp folder') }, adapters, {}, 0);
  assert.equal(again.explained[0].filed, null, 'the same gap on the next wake: nothing more');
  checkEnded(db, 'G');
});

test('a manual read of a line that locked while it was read stores one unread manual check-in, and a scheduled read stays skipped', async () => {
  const { db } = world({ ...DISK, source: { type: 'judged-text', text: 'the free disk page', question: 'How much is free?' }, readOn: 'anywhere' });
  build(db, 'B1');
  await proveLines(db, 'G');
  const run = manual => {
    db.kv('proofsched:pending:G', JSON.stringify({ at: db.now(), lines: [1], ...(manual ? { manual: true } : {}) }));
    return countProofs(db, 'G#m', db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value: 3 }] } }, {});
  };
  await run(false);
  assert.equal(db.checkIns('G', 1).length, 0, 'a scheduled read stays skipped');
  await run(true);
  const got = db.checkIns('G', 1, { manual: true });
  assert.deepEqual(got.map(c => [c.unread, c.manual, c.value ?? null]), [[true, true, null]]);
  assert.match(got[0].reason, /locked while it was being read/);
  assert.equal(db.kv('proofsched:pending:G'), null, 'the check ended');
});

// A fact older than the unlock: a repository made private last week. No window: the proof asks whether it is true now.
const OLD = T0 - 24 * HOUR;
const fact = (db, value, made = OLD) => countProofs(db, `G#${db.now()}`, db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value, made: new Date(made).toISOString() }] } }, {});
async function unlocked(proof) {
  // A line met by a reading, then opened again by a new ticket: the count begins again, and the old reading never counts.
  const w = world(proof);
  await proveLines(w.db, 'G');
  await fact(w.db, 80);
  w.clock.now += MIN;
  w.db.reopenLines('G', [1]);
  await proveLines(w.db, 'G');
  w.clock.now += MIN;
  return w;
}

test('a yes read after the unlock counts, however old the fact it shows; the same yes read before the unlock does not', async () => {
  const { db } = await unlocked();
  await proveLines(db, 'G');
  assert.equal(line1(db).mark.state, 'waiting', 'the reading from before the unlock counts for nothing');
  assert.deepEqual((await fact(db, 80)).met, [1], 'the fresh reading of the same fact closes the line');
  assert.equal(line1(db).state, 'met');
});

test('a yes about an old fact never counts past a newer no', async () => {
  const { db, clock } = await unlocked();
  await fact(db, 12, T0 + MIN);
  clock.now += MIN;
  assert.deepEqual((await fact(db, 80)).met, [], 'a miss made after the fact stands');
  const w = await unlocked();
  await fact(w.db, 12);
  assert.equal(w.db.checkIns('G', 1).at(-1).value, 12, 'a second reading of one moment replaces the first');
  assert.equal(line1(w.db).mark.state, 'waiting');
});

test('a yes about an old fact does not count for a proof with a window, for another source, or from a run that began before the unlock', async () => {
  const windowed = await unlocked({ ...DISK, window: { count: 1, unit: 'days', reason: 'one busy day' } });
  assert.deepEqual((await fact(windowed.db, 80)).met, []);
  assert.ok(windowed.db.checkIns('G', 1).every(x => !(x.made > line1(windowed.db).mark.from)), 'none counts');
  const other = await unlocked();
  other.db.addCheckIns('G', 1, [{ value: 80, made: OLD, source: 'another source' }]);
  await proveLines(other.db, 'G');
  assert.equal(line1(other.db).mark.state, 'waiting');
  const early = await unlocked();
  early.db.addCheckIns('G', 1, [{ value: 80, made: OLD, began: T0 }]);
  await proveLines(early.db, 'G');
  assert.equal(line1(early.db).mark.state, 'waiting', 'what it read may be from before the work landed');
});

test('a proof read while locked is due at once when its lock opens, once', async () => {
  const { db, clock } = world({ ...DISK, trigger: { type: 'clock', every: 6, unit: 'hours' } });
  build(db, 'B1');
  await proveLines(db, 'G');
  scheduleProofs(db);
  clock.now += 6 * HOUR;
  assert.ok(await read(db, 12), 'read on its clock while locked');
  clock.now += MIN;
  finish(db, 'B1');
  await proveLines(db, 'G');
  assert.ok(await read(db, 12), 'due at the unlock, not 6 hours later');
  clock.now += MIN;
  assert.equal(await read(db, 12), null, 'then on its clock');
});

test('a line whose stored check-ins already meet its proof closes on the tick, with no check', async () => {
  const { db, clock, adapters } = world();
  await proveLines(db, 'G');
  clock.now += MIN;
  db.addCheckIns('G', 1, [{ value: 80, made: clock.now }]);
  await proveLines(db, 'G');
  assert.equal(line1(db).mark.state, 'met');
  assert.notEqual(line1(db).state, 'met');
  db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: clock.now, value: '0', method: 'x' }]);
  await proofLooks(db, adapters);
  assert.equal(line1(db).state, 'met');
  assert.equal(db.eventsOf(['G']).filter(e => e.type === 'proof.met').length, 1);
  await proofLooks(db, adapters);
  assert.equal(db.eventsOf(['G']).filter(e => e.type === 'proof.met').length, 1, 'once');
});

test('a check that ended with no count is due again at once, a bounded number of times, and a count clears the tries', async () => {
  const { db, clock } = world({ ...DISK, trigger: { type: 'clock', every: 6, unit: 'hours' } });
  scheduleProofs(db);
  clock.now += 6 * HOUR;
  assert.equal(scheduleProofs(db).length, 1);
  for (let i = 0; i < RETRIES; i++) {
    checkFailed(db, dueProofs(db)[0]);
    clock.now += 1000;
    assert.equal(scheduleProofs(db).length, 1, `try ${i + 1} is due at once`);
  }
  checkFailed(db, dueProofs(db)[0]);
  clock.now += 1000;
  assert.deepEqual(scheduleProofs(db), [], 'then it waits for its clock');
  clock.now += 6 * HOUR;
  assert.ok(await read(db, 12));
  clock.now += 6 * HOUR;
  scheduleProofs(db);
  checkFailed(db, dueProofs(db)[0]);
  assert.equal(scheduleProofs(db).length, 1, 'tried again after a count');
});

test('a miss a windowed proof read is never replaced by a later reading of the same moment', () => {
  const { db, clock } = world({ ...DISK, window: { count: 1, unit: 'days', reason: 'one busy day' } });
  db.addCheckIns('G', 1, [{ value: 12, made: T0 }]);
  clock.now += MIN;
  db.addCheckIns('G', 1, [{ value: 80, made: T0 }]);
  assert.deepEqual(db.checkIns('G', 1).map(x => [x.value, x.got]), [[12, T0 + MIN]]);
});

test('a met line opened again does not close on the next tick from its old readings', async () => {
  const { db, clock, adapters } = world();
  await proveLines(db, 'G');
  await fact(db, 80, clock.now);
  assert.equal(line1(db).state, 'met');
  clock.now += MIN;
  db.reopenLines('G', [1]);
  for (let i = 0; i < 3; i++) { clock.now += MIN; await proofLooks(db, adapters); }
  assert.equal(line1(db).state, 'open');
  assert.deepEqual((await fact(db, 80, T0)).met, [1], 'a fresh reading closes it');
});
