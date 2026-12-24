// `stops --repeats` (src/stops.mjs): one number from stored runs, each of its parts on rows made here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { unrecorded, unbacked, loops, overdue, repeats } from '../src/stops.mjs';
import { CLEARED, recordStop } from '../src/restart-gate.mjs';

const DAY = 24 * 3600_000;
// A clock that moves a millisecond each read: the order of a run's end, a stop and a start never ties, however fast the machine.
const tick = () => { let t = 1_000_000_000_000; return () => ++t; };
const make = () => { const db = open(':memory:', { now: tick() }); db.upsertTicket({ id: 'W', source: 'local', title: 'W', job: 'build', intent: 'open', blockers: [] }); return db; };
const run = (db, id, { allowed, end = ['cancelled', { reason: 'withdrawn', by: 'waits' }], job = 'build', ticket = 'W', on } = {}) => {
  db.startRun({ id, ticket, job, allowed });
  if (on) recordStop(db, { id, ticket }, 'waits', on); // the stop is written before the move, as the runner does; the move then adds none
  if (end) db.moveRun(id, ['running'], end[0], end[1]);
};
const since = db => db.now() - DAY;

test('a start with no record of what allowed it counts, a side job does not', () => {
  const db = make();
  run(db, 'W#1', { allowed: 'first' });
  run(db, 'W#2');
  run(db, 'W#3', { job: 'proof-check' });
  assert.equal(unrecorded(db, since(db)), 1);
});

test('a rule the stored facts do not bear out counts', () => {
  let t = 1_000_000_000_000; // every read of the clock moves on, so no two stored times tie on a fast runner
  const db = open(':memory:', { now: () => (t += 5) });
  db.upsertTicket({ id: 'W', source: 'local', title: 'W', job: 'build', intent: 'open', blockers: [] });
  db.upsertTicket({ id: 'D', source: 'local', title: 'D', job: 'build', intent: 'open' });
  run(db, 'W#1', { allowed: 'first' });
  recordStop(db, db.run('W#1'), 'waits', ['D']);
  run(db, 'W#2', { allowed: 'b', on: ['D'] }); // D never closed
  assert.equal(unbacked(db, since(db)), 1, 'b is not borne out');
  db.upsertTicket({ id: 'D', source: 'local', intent: 'closed' });
  run(db, 'W#3', { allowed: 'b' });
  assert.equal(unbacked(db, since(db)), 1, 'D closed before W#2 ended, so a later b is judged on its own run');
  run(db, 'W#4', { allowed: 'f' }); // nobody answered
  assert.equal(unbacked(db, since(db)), 2);
  run(db, 'W#5', { allowed: 'first' }); // a run came before
  assert.equal(unbacked(db, since(db)), 3);
});

test('a ticket started more than 3 times in an hour with no change counts', () => {
  const db = make();
  for (let i = 1; i <= 4; i++) run(db, `W#${i}`, { allowed: 'c' });
  assert.equal(loops(db, since(db)), 1);
  const calm = make();
  for (let i = 1; i <= 3; i++) run(calm, `W#${i}`, { allowed: 'c' });
  assert.equal(loops(calm, since(calm)), 0, 'three starts are not a loop');
  const changed = make();
  for (let i = 1; i <= 4; i++) { run(changed, `W#${i}`, { allowed: 'a' }); changed.upsertTicket({ id: 'W', source: 'local', title: `W${i}` }); }
  assert.equal(loops(changed, since(changed)), 0, 'a person changed it each time');
});

test('a ticket whose cause cleared over an hour ago, that the plan would place now and that has not started, counts', () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W', source: 'local', title: 'W', job: 'build', intent: 'open', blockers: [] });
  run(db, 'W#1', { allowed: 'first' });
  t += 1000;
  db.kv(`${CLEARED}W`, JSON.stringify({ run: 'W#1', rule: 'b', at: t }));
  t += 2 * 3600_000;
  assert.equal(overdue(db, t, new Set(['W'])), 1);
  assert.equal(overdue(db, t, new Set()), 0, 'the plan would not place it');
  db.kv(`${CLEARED}W`, JSON.stringify({ run: 'W#1', rule: 'b', at: t - 60_000 }));
  assert.equal(overdue(db, t, new Set(['W'])), 0, 'cleared a minute ago');
  db.kv(`${CLEARED}W`, JSON.stringify({ run: 'W#1', rule: 'b', at: t - 7200_000 }));
  run(db, 'W#2', { allowed: 'b' });
  assert.equal(overdue(db, t, new Set(['W'])), 0, 'it started after the cause cleared');
});

test('the number adds the parts, and 1 when no run started', () => {
  const db = make();
  assert.equal(repeats(db, { hours: 24 }), 1, 'no run started');
  run(db, 'W#1', { allowed: 'first' });
  assert.equal(repeats(db, { hours: 24 }), 0);
  run(db, 'W#2');
  assert.equal(repeats(db, { hours: 24 }), 1, 'one start with no record');
});
