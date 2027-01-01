// The planted press when the tracker has dropped its ticket, and a press whose tab never writes an end record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plantedPress, PLANTED_TICKET } from '../src/page-planted.mjs';
import { PLACES, closeLostPresses, pressReport, pressesOf, startPress } from '../src/page-press.mjs';

test('a planted ticket a tracker pull closed is held again and the press ends loaded from each place', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  let t = 1_000_000;
  const drive = async ({ place, ticket, round }) => { const s = await startPress(db, { ticket, round, place, planted: true, port: 1, up: async () => ({ ok: true, status: 200 }), now: () => t }); assert.ok(s.ok); };
  for (let i = 0; i < 3; i++) {
    t += 3600_000;
    if (i === 1) db.upsertTicket({ id: PLANTED_TICKET, source: 'linear', title: 'x', job: 'build', intent: 'closed' });
    await plantedPress(db, { drive, now: () => t });
    closeLostPresses(db, { now: () => t + 20_000 }); // the tab never writes an end record
  }
  assert.equal(db.ticket(PLANTED_TICKET).intent, 'held');
  assert.deepEqual(pressesOf(db).map(p => [p.place, p.result]), PLACES.map(p => [p, 'loaded']));
  assert.equal(pressReport(db, t + 20_000).testFaults.length, 0);
});

test('a press whose end record is never written ends loaded when the page answered, within 15 s', async () => {
  const db = open(':memory:');
  db.setTracker('linear');
  let t = 2_000_000;
  await plantedPress(db, { drive: async ({ place, ticket, round }) => { await startPress(db, { ticket, round, place, planted: true, port: 1, up: async () => ({ ok: true, status: 200 }), now: () => t }); }, now: () => t });
  assert.deepEqual(closeLostPresses(db, { now: () => t + 15_000 }), []);
  assert.equal(closeLostPresses(db, { now: () => t + 15_001 }).length, 1);
  const p = pressesOf(db).at(-1);
  assert.deepEqual([p.result, p.closedBy, p.ms <= 15_100], ['loaded', 'engine', true]);
});
