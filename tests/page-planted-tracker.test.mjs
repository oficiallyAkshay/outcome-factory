// The planted press under a connected tracker: its kept page exists and ends loaded from each place, a test fault is no failed press and
// never resets the count, and a press with the page server stopped starts it and ends loaded within 10 s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plantedPress } from '../src/page-planted.mjs';
import { PLACES, endPress, pressReport, pressesOf, startPress } from '../src/page-press.mjs';

const drive = db => async ({ place, ticket, round }) => {
  const s = await startPress(db, { ticket, round, place, planted: true, port: 1, up: async () => ({ ok: true, status: 200 }) });
  endPress(db, s.press, { result: 'loaded', title: 'Press test page', url: s.url });
};

test('with a connected tracker, a planted press opens a kept page and ends loaded from needs, graph and sheet', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  let t = 1_000_000;
  for (let i = 0; i < 3; i++) { t += 3600_000; await plantedPress(db, { drive: drive(db), now: () => t }); }
  const all = pressesOf(db);
  assert.deepEqual(all.map(p => [p.place, p.result, p.answer]), PLACES.map(p => [p, 'loaded', 'ok']));
  assert.equal(pressReport(db, t).testFaults.length, 0);
});

test('when no kept page can be made, the planted press records a test fault, not a failed press, and the count is not reset', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  let t = 1_000_000;
  for (let i = 0; i < 3; i++) { t += 3600_000; await plantedPress(db, { drive: drive(db), now: () => t }); }
  const before = pressReport(db, t);
  const realAsk = db.upsertTicket;
  // Keep the planted question out of reach: no open question and a ticket write that is refused.
  db.openQuestion = () => null;
  db.upsertTicket = () => { throw new Error('no ticket can be made'); };
  db.ticket = () => null;
  t += 3600_000;
  const r = await plantedPress(db, { drive: drive(db), now: () => t });
  void realAsk;
  assert.equal(r.testFault, true);
  const after = pressReport(db, t);
  assert.equal(pressesOf(db).length, 3, 'no press is added');
  assert.equal(after.rows.length, before.rows.length);
  assert.equal(after.count, before.count, 'the count is not reset');
  assert.equal(after.testFaults.length, 1);
  assert.match(after.testFaults[0].fault, /no ticket/);
});

test('a planted press with the page server stopped starts it and ends loaded within 10 s', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  let up = false;
  const r = await plantedPress(db, {
    drive: async () => { throw new Error('not used'); },
    stopServer: async () => { up = false; },
    pressStopped: async ({ place, ticket, round }) => {
      const s = await startPress(db, { ticket, round, place, planted: true, stoppedFirst: true, port: 1, up: async () => (up ? { ok: true, status: 200 } : { ok: false }), startServer: async () => { up = true; }, sleep: async () => {} });
      endPress(db, s.press, { result: 'loaded', title: 'Press test page', url: s.url });
    },
  });
  const p = pressesOf(db).at(-1);
  assert.deepEqual([r.stopped, p.stoppedServer, p.result, p.ms <= 10_000], [true, true, 'loaded', true]);
});

test('the hourly entry opens a kept page from each place when the handle does not know the tracker and no press-test ticket exists', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  db.tracker = () => null; // a handle that cannot name the tracker the write check enforces
  assert.equal(db.ticket('press-test'), undefined);
  const { periodic } = await import('../src/intake.mjs');
  const { plantedTask } = await import('../src/page-planted.mjs');
  let t = 1_000_000;
  const due = periodic({ press: plantedTask(async () => { await plantedPress(db, { drive: drive(db), now: () => t }); return true; }) }, { now: () => t, db });
  for (let i = 0; i < 4; i++) { t += i === 0 ? 5 * 60_000 : 3600_000; await due(); await new Promise(r => setTimeout(r, 20)); }
  assert.deepEqual(pressesOf(db).slice(0, 3).map(p => [p.place, p.result]), PLACES.map(p => [p, 'loaded']));
  assert.equal(pressReport(db, t).testFaults.length, 0);
  assert.equal(db.ticket('press-test').source, 'linear');
});
