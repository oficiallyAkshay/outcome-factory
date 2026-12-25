// The gates of a pass (src/pass-gate.mjs): a part runs when its tables are written, and all of them on the full check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { passGate, FULL_MS } from '../src/pass-gate.mjs';
import { createController } from '../src/controller.mjs';

function setup(opts) {
  const db = open(':memory:'), logs = [], gate = passGate(db, { log: m => logs.push(m), ...opts });
  let n = 0;
  const run = async (now, { tables = ['tickets'], part, changed, force } = {}) => {
    gate.begin(now, force);
    await gate.run('p', tables, () => { n++; part?.(); }, changed);
    return n;
  };
  return { db, gate, logs, run };
}
const ticket = (db, id) => db.upsertTicket({ id, source: 'test', title: id });

test('a part runs when its table is written, on the full check, and when forced', async () => {
  const { db, run } = setup();
  assert.equal(await run(0), 1); // the first pass
  assert.equal(await run(1), 1);
  db.kv('mark', 1);
  assert.equal(await run(2), 1); // a table it does not name
  ticket(db, 'A');
  assert.equal(await run(3), 2);
  assert.equal(await run(4, { changed: true }), 3);
  assert.equal(await run(5, { force: true }), 4);
  assert.equal(await run(5 + FULL_MS - 1), 4);
  assert.equal(await run(5 + FULL_MS), 5);
  assert.equal(await run(0), 6); // the clock went back
  assert.throws(() => db.tx(() => { ticket(db, 'B'); throw new Error('undo'); }), /undo/);
  assert.equal(await run(1), 7); // a rollback: every token is new
  db.close();
});

test('a part with no table runs on the full check only, and one that throws runs again', async () => {
  const { db, run } = setup();
  assert.equal(await run(0, { tables: [] }), 1);
  ticket(db, 'A');
  assert.equal(await run(1, { tables: [] }), 1);
  assert.equal(await run(FULL_MS, { tables: [] }), 2);
  await assert.rejects(run(FULL_MS + 1, { changed: true, part: () => { throw new Error('broken'); } }), /broken/);
  assert.equal(await run(FULL_MS + 2), 4);
  db.close();
});

test('a part that writes on the full check while its tables stood still is logged as a missed change', async () => {
  const { db, logs, run } = setup();
  let at = 0;
  const part = () => { if (at) db.kv('late', at); }; // what it writes follows the clock, not its table
  await run(0, { part });
  at = 1;
  await run(FULL_MS, { part, force: true });
  assert.deepEqual(logs, []); // new settings: what a part writes may change with no table written
  await run(2 * FULL_MS, { part });
  assert.deepEqual(logs, ['pass gate: p missed a change']);
  db.close();
});

test('with the gates off, every part runs on every pass', async () => {
  const { db, run } = setup({ off: true });
  assert.equal(await run(0, { tables: [] }), 1);
  assert.equal(await run(1, { tables: [] }), 2);
  db.close();
});

test('the controller says which pass was a full check, and new settings make one', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [], slots: 1 });
  const full = async ms => { t += ms; await ctl.tick(); return ctl.wasFull(); };
  assert.equal(await full(0), true);
  assert.equal(await full(1000), false);
  ctl.configure({ slots: 2 });
  assert.equal(await full(1000), true);
  assert.equal(await full(FULL_MS - 1), false);
  assert.equal(await full(1), true);
  ctl.configure({ paused: true });
  await full(1000);
  ctl.configure({ paused: false });
  assert.equal(await full(1000), true);
  await ctl.shutdown({ grace: 0 });
  db.close();
});
