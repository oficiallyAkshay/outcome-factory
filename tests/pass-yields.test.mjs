// One planning pass gives other work a turn often enough that no part of it holds the engine for long, on a board of the live size
// (6,400 tickets), the first pass after a start included. The longest stretch between two turns is measured and held to a quarter
// second, scaled by a fixed loop of the same machine (a slow runner earns a longer bar, as in tests/fixtures/load-board.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { noteClears, recordStop, CLEARED } from '../src/restart-gate.mjs';

const BAR_MS = 250;
const yardstick = () => { const t = process.hrtime.bigint(); let x = 0; for (let i = 0; i < 2e7; i++) x += i % 7; return Math.max(1, (Number(process.hrtime.bigint() - t) / 1e6 + x * 0) / 40); };

function board(now) {
  const db = open(':memory:', { now, log: () => {} });
  db.tx(() => {
    for (let g = 0; g < 320; g++) {
      db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: 'open' });
      for (let k = 0; k < 19; k++) {
        const closed = (g * 19 + k) % 100 < 88;
        db.upsertTicket({ id: `K-${g}-${k}`, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: closed ? 'closed' : 'open', rank: g * 19 + k, repo: 'x' });
      }
    }
  });
  return db;
}

test('no part of a pass on 6,400 tickets runs over a quarter second without giving other work a turn', async () => {
  let t = 1_000_000;
  const db = board(() => t);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM tickets').get().n, 6400);
  let last = Date.now(), worst = 0, at = '';
  const turn = name => { const d = Date.now() - last; if (d > worst) { worst = d; at = name; } };
  const ctl = createController(db, {
    lanes: [{ id: 'm', catchAll: true, slots: 3 }], slots: 3, ttl: 86_400_000, log: () => {},
    between: async name => { turn(name); await new Promise(ok => setImmediate(ok)); last = Date.now(); },
    runbooks: { build: { id: 'build', steps: [{ id: 'wait', kind: 'wait' }] }, review: { id: 'review', steps: [] } }, code: {},
  });
  const scale = yardstick();
  try {
    for (let i = 0; i < 3; i++) { // the first pass is the one after a start
      last = Date.now();
      await ctl.tick();
      turn('end of pass');
      t += 1000;
    }
    console.log(`longest stretch without a turn: ${worst} ms (before ${at}), bar ${Math.round(BAR_MS * scale)} ms`);
    assert.ok(worst <= BAR_MS * scale, `a part ran ${worst} ms before the gap ${at}`);
  } finally { await ctl.shutdown({ grace: 10 }); db.close(); }
});

test('the marks of every ticket are read in one query for a pass, not one read of the intake table for each ticket', async () => {
  const db = open(':memory:');
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 40 }], slots: 40, log: () => {},
    runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'wait' }] } }, code: {} });
  for (let i = 0; i < 40; i++) db.upsertTicket({ id: `T-${i}`, source: 'test', title: `T-${i}`, job: 'build', intent: 'open', repo: 'x' });
  await ctl.tick();
  // Each run is withdrawn for a ticket that waits for a blocker nobody holds: its ticket is open again, with a record.
  for (const r of db.runsIn('running', 'waiting')) { recordStop(db, r, 'blocker', ['GONE']); db.moveRun(r.id, ['running', 'waiting'], 'cancelled', { reason: 'withdrawn', by: 'blocker' }); }
  const names = [];
  const spy = Object.assign(Object.create(db), { kv: (n, v) => { if (v === undefined) names.push(n); return db.kv(n, v); } });
  noteClears(spy, []);
  assert.equal(names.filter(n => n.startsWith(CLEARED)).length, 0, 'no mark is read one at a time');
  const marked = db.kvKeys(CLEARED).length;
  assert.equal(marked, 40, 'each ticket that may start again is marked');
  noteClears(spy, []);
  assert.equal(db.kvKeys(CLEARED).length, marked, 'a second pass marks the same tickets');
  await ctl.shutdown({ grace: 10 });
  db.close();
});
