// The hourly planted press, driven the way the scheduler drives it, against a tracker that holds no press-test ticket: every press that
// starts gets an answer and an end record, even when the page probe throws or the engine stops with a press open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { periodic } from '../src/intake.mjs';
import { ensurePlanted, plantedPress, plantedTask } from '../src/page-planted.mjs';
import { PLACES, closeLostPresses, pressReport, pressesOf, startPress } from '../src/page-press.mjs';

test('the hourly job ends each press in a true reason when the page probe throws, with no press-test ticket in the tracker', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  assert.equal(db.ticket('press-test'), undefined);
  let t = 1_000_000;
  // The drive starts a press on the real press code and does not catch a probe that throws; the browser never makes an end call.
  const drive = async ({ place, ticket, round }) => { await startPress(db, { ticket, round, place, planted: true, port: 1, up: async () => { throw new Error('probe broke'); } }); };
  const due = periodic({ press: plantedTask(async () => { await plantedPress(db, { drive, now: () => t }); return true; }) }, { now: () => t, db });
  for (let i = 0; i < 3; i++) { t += i === 0 ? 5 * 60_000 : 3600_000; await due(); await new Promise(r => setTimeout(r, 20)); }
  const all = pressesOf(db);
  assert.deepEqual(all.map(p => p.place), PLACES);
  for (const p of all) assert.ok(p.answer, `press ${p.n} has an answer`);
  assert.equal(pressReport(db, t).testFaults.length, 0);
  assert.ok(!all.some(p => /not in the connected tracker/.test(p.drive ?? '')));
});

test('a press left open when the engine stops is closed at once with an end record', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  const { ticket, round } = ensurePlanted(db);
  const s = await startPress(db, { ticket, round, place: 'needs', planted: true, port: 1, up: async () => ({ ok: true, status: 200 }) });
  assert.equal(pressesOf(db).at(-1).ended, undefined);
  assert.deepEqual(closeLostPresses(db, { all: true }), [s.press]);
  const p = pressesOf(db).at(-1);
  assert.ok(p.ended);
  assert.equal(p.closedBy, 'engine');
});
