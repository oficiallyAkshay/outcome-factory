// A named time makes a proof due once, whatever its trigger (src/proof-schedule.mjs namedDue): the wake every not-yet pick names
// (src/proof-why.mjs), and the date a line runs until. One read answers each, even when it misses. A judged-text read the merge or a
// named time asks for is made even when its evidence did not change (src/proof-read.mjs readDue).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { scheduleProofs, dueProofs, nextCheckOf, proofClockDue } from '../src/proof-schedule.mjs';
import { readDue, countProofs } from '../src/proof-read.mjs';
import { readWhy, explainRed, UNREADABLE_WAIT } from '../src/proof-why.mjs';
import { noteRead } from '../src/proof-print.mjs';
import { untilOf, heldUntil } from '../src/due.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { proveLines } from '../src/proof-watch.mjs';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, T0 = Date.UTC(2026, 11, 26, 15);
const SOURCE = { type: 'command', command: 'records --json', read: 'the records written', select: 'field:count' };
const proofOf = trigger => ({ target: { comparison: '>=', number: 3, unit: 'count' }, window: null, trigger, source: SOURCE, readOn: 'engine Mac' });
const EVENT = { type: 'event', event: 'ticket-done' }, WEEKLY = { type: 'clock', every: 7, unit: 'days' };

function world(trigger, text = 'At least 3 records are written [records]') {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, title: 'Records goal', body: `## Done when\n- ${text}\n- Ship the writer` });
  db.setTypedProof('G', 1, proofOf(trigger));
  return { db, clock, adapters: { tracker: local({ db }) } };
}
const line1 = db => db.lines('G')[0];
// The scheduler's pass; when line 1 is due, a proof check reads it by code (the command prints a count of 1, a miss).
async function read(w) {
  if (!scheduleProofs(w.db).some(d => d.lines.includes(1))) return null;
  const pending = dueProofs(w.db)[0];
  const due = await readDue(w.db, w.db.ticket('G'), { sync: async () => null, ctx: { shell: async () => '{"count":1}' } });
  await countProofs(w.db, `G#${w.db.now()}`, w.db.ticket('G'), { due }, w.adapters);
  return pending;
}
// The first read, then a not-yet pick that waits `minutes`.
async function waiting(trigger, minutes) {
  const w = world(trigger);
  await read(w); // the unlock
  w.clock.now += 31 * MIN;
  assert.ok(await read(w), 'the first read');
  const red = [{ line: 1, state: 'missed', reason: 'the check-in gave 1' }];
  await explainRed(w.db, 'G#why', w.db.ticket('G'), { count: { red }, why: { why: [{ line: 1, pick: 'not-yet', reason: 'records come in slowly', wait: { for: 'the next batch', minutes } }] } }, w.adapters, {}, 0);
  return { w, until: w.db.now() + minutes * MIN };
}

test('a not-yet wait makes an event proof due once at its time, and never again after that read', async () => {
  const { w, until } = await waiting(EVENT, 120);
  w.clock.now += 60 * MIN;
  assert.equal(await read(w), null, 'not due before the wait ends');
  assert.deepEqual(nextCheckOf(w.db, 'G', line1(w.db)), { kind: 'event', at: null, event: 'ticket-done', wake: until }, 'the line names its wake');
  assert.equal(proofClockDue(w.db), until, 'the engine timer fires at the wake');
  w.clock.now = until;
  assert.deepEqual((await read(w)).named, [1], 'due at the wake, with no event');
  w.clock.now += MIN;
  assert.equal(await read(w), null, 'one read answers the wake, though it missed');
  w.clock.now += DAY;
  assert.equal(await read(w), null, 'still nothing the next day');
});

test('a not-yet wait wakes a weekly clock proof long before its clock, and the clock keeps its time', async () => {
  const { w, until } = await waiting(WEEKLY, 180);
  const clock = nextCheckOf(w.db, 'G', line1(w.db));
  assert.deepEqual(clock, { kind: 'clock', at: until }, 'the next read is the wake');
  w.clock.now = until;
  const d = await read(w);
  assert.deepEqual([d.named, d.extra], [[1], [1]], 'a named read, over and above the clock');
  w.clock.now += MIN;
  assert.equal(await read(w), null, 'once');
  assert.ok(nextCheckOf(w.db, 'G', line1(w.db)).at > until + HOUR, 'back on its own clock');
});

test('a line\'s until date makes its proof due once when it passes, whatever its trigger', async () => {
  const end = Date.UTC(2026, 11, 28, 23, 59, 59, 999);
  const w = world(EVENT, 'Records keep being written until 2026-12-28 [records]');
  assert.deepEqual([untilOf(line1(w.db).text), heldUntil(line1(w.db).text, end + 1)], [end, null]);
  await read(w); // the unlock
  w.clock.now += 31 * MIN;
  assert.ok(await read(w), 'the first read');
  w.clock.now = end - HOUR;
  assert.equal(await read(w), null, 'not due before the date');
  assert.equal(proofClockDue(w.db), end, 'the engine timer fires at the date');
  w.clock.now = end + MIN;
  assert.deepEqual((await read(w)).named, [1], 'due once the date passed');
  w.clock.now += HOUR;
  assert.equal(await read(w), null, 'one read for the date, though it missed');
});

test('every not-yet pick names its wake: one without goes back once, then waits the fallback hour', async () => {
  const red = [{ line: 1, state: 'broke', reason: 'it broke' }];
  const bare = { why: [{ line: 1, pick: 'not-yet', reason: 'still filling' }] };
  assert.throws(() => readWhy(bare, red), e => e.noWait === true && /picks not-yet with no "wait"/.test(e.message), 'not only on a proof that keeps missing');
  assert.deepEqual(readWhy(bare, red, { needWait: false }).get(1).wait.minutes, UNREADABLE_WAIT);
  const w = world(EVENT);
  await read(w);
  w.clock.now += 31 * MIN;
  await read(w);
  await assert.rejects(explainRed(w.db, 'G#w', w.db.ticket('G'), { count: { red }, why: bare }, w.adapters, {}, 2), e => /Send the whole RESULT line again/.test(e.reask), 'sent back');
  w.db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:G#w:proof-check/explain:1', body: { text: 'again' } });
  const out = await explainRed(w.db, 'G#w', w.db.ticket('G'), { count: { red }, why: bare }, w.adapters, {}, 2);
  assert.deepEqual(out.explained, [{ line: 1, pick: 'not-yet' }], 'sent back once only');
  assert.equal(nextCheckOf(w.db, 'G', line1(w.db)).wake, w.db.now() + UNREADABLE_WAIT * MIN, 'due again in the fallback hour');
});

test('a judged-text read after a merge or at a named time is made even when its evidence did not change', async () => {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Page goal', body: '## Done when\n- The page shows the count [page]' });
  db.setTypedProof('G', 1, { target: 'yes', window: null, trigger: { type: 'clock', every: 1, unit: 'days' }, source: { type: 'judged-text', text: 'the page', question: 'Does it show the count?' }, readOn: 'anywhere' });
  noteRead(db, 'G', db.lines('G')[0], { ok: true });
  clock.now += HOUR;
  const due = async pending => { db.kvJson('proofsched:pending:G', { at: clock.now, lines: [1], ...pending }); return (await readDue(db, db.ticket('G'), { sync: async () => null })).proofs.map(p => p.line); };
  assert.deepEqual(await due({}), [], 'a plain read an hour later is skipped: at most once a day');
  assert.deepEqual(await due({ wake: [1] }), [1], 'a read after a merge is made');
  assert.deepEqual(await due({ named: [1] }), [1], 'a read for a named time is made');
});

test('the last build ticket done under a line wakes an event proof whose event never comes, once', async () => {
  const w = world({ type: 'event', event: 'release-published' });
  w.db.upsertTicket({ id: 'FIX', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build FIX', line: 1 });
  await proveLines(w.db, 'G');
  await read(w);
  w.clock.now += 31 * MIN;
  assert.ok(await read(w), 'the first read');
  w.clock.now += HOUR;
  assert.equal(await read(w), null, 'no release, so nothing is due');
  w.db.upsertTicket({ id: 'FIX', source: 's', intent: 'closed' });
  await proveLines(w.db, 'G');
  w.clock.now += MIN;
  assert.deepEqual((await read(w)).wake, [1], 'due at once after the merge');
  w.clock.now += HOUR;
  assert.equal(await read(w), null, 'one read for the merge, though it missed');
});
