// The planted press of Open page: its schedule fires once each hour and takes the three places by turns, a press whose tab never reports is
// closed as failed within 15 s, and a press made with the page server stopped starts it and ends loaded within 10 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { periodic } from '../src/intake.mjs';
import { PLANTED_TICKET, plantedPress, plantedTask } from '../src/page-planted.mjs';
import { PLACES, closeLostPresses, endPress, pressReport, pressesOf, startPress } from '../src/page-press.mjs';

const HOUR = 3600_000;
const appDrive = db => async ({ place, ticket, round }) => {
  const s = await startPress(db, { ticket, round, place, planted: true, port: 1, up: async () => ({ ok: true, status: 200 }) });
  endPress(db, s.press, { result: 'loaded', title: 'Press test page', url: s.url });
};

test('the planted press schedule fires once each hour, by turns on the three places, with a start and an end record', async () => {
  const db = open(':memory:');
  let t = 1_000_000;
  const runs = [];
  const due = periodic({ press: plantedTask(async () => { const r = await plantedPress(db, { drive: a => appDrive(db)(a), now: () => t }); runs.push(r); return true; }) }, { now: () => t, db });
  const tick = async ms => { t += ms; await due(); await new Promise(r => setTimeout(r, 20)); };
  await tick(60_000); assert.equal(runs.length, 0, 'not before the first wait');
  await tick(5 * 60_000); assert.equal(runs.length, 1);
  await tick(30 * 60_000); assert.equal(runs.length, 1, 'once an hour, not more');
  await tick(HOUR); assert.equal(runs.length, 2);
  await tick(HOUR); assert.equal(runs.length, 3);
  const all = pressesOf(db);
  assert.deepEqual(all.map(p => p.place), PLACES);
  for (const p of all) assert.deepEqual([p.planted, typeof p.started, typeof p.ended, p.ticket], [true, 'number', 'number', PLANTED_TICKET]);
  assert.equal(pressReport(db, t).rows.length, 3);
});

test('a press whose tab never reports and whose page was gone gets a reason end record within 15 s', async () => {
  const db = open(':memory:');
  let t = 5_000_000;
  const s = await startPress(db, { ticket: PLANTED_TICKET, round: 1, place: 'needs', planted: true, port: 1, up: async () => ({ ok: true, status: 200 }), now: () => t });
  assert.equal(s.ok, false); // no planted question in this store; the start record is still there
  assert.deepEqual(closeLostPresses(db, { now: () => t + 15_000 }), [], 'not yet at 15 s');
  t += 15_001;
  assert.deepEqual(closeLostPresses(db, { now: () => t }), [s.press]);
  const p = pressesOf(db)[0];
  assert.deepEqual([p.result, p.ended, p.ms <= 15_100], ['reason', t, true]);
  assert.deepEqual(closeLostPresses(db, { now: () => t + 1 }), [], 'an ended press is left alone');
});

test('a planted press that hangs is cut, recorded as failed, and the next one runs', async () => {
  const db = open(':memory:');
  await plantedPress(db, { drive: () => new Promise(() => {}), limitMs: 50 });
  const p = pressesOf(db).at(-1);
  assert.deepEqual([p.planted, p.result], [true, 'failed']);
  const r = await plantedPress(db, { drive: appDrive(db), limitMs: 50 });
  assert.equal(r.presses, 1);
});

test('a planted press with the page server stopped starts it and ends loaded within 10 s', async () => {
  const db = open(':memory:');
  let up = true, started = 0;
  const r = await plantedPress(db, {
    drive: async () => assert.fail('the stopped press is not driven by the app'),
    stopServer: async () => { up = false; },
    pressStopped: async ({ place, ticket, round, stoppedFirst }) => {
      const s = await startPress(db, { ticket, round, place, planted: true, stoppedFirst, port: 1, up: async () => (up ? { ok: true, status: 200 } : { ok: false }), startServer: async () => { started++; up = true; } });
      assert.equal(s.ok, true);
      endPress(db, s.press, { result: 'loaded', title: 'Press test page', url: s.url });
    },
  });
  assert.equal(r.stopped, true);
  const p = pressesOf(db).at(-1);
  assert.deepEqual([started, p.stoppedServer, p.result, p.ms <= 10_000, typeof p.started], [1, true, 'loaded', true, 'number']);
});
