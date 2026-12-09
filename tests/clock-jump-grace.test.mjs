// After a laptop sleep or a clock step every claim looks lapsed for one beat: no run is reclaimed (nor a job killed) until healthy heartbeats can renew.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

function setup() {
  let wall = 1_000_000, mono = 0;
  const db = open(':memory:', { now: () => wall });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'other' });
  const logs = [];
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, log: m => logs.push(m), mono: () => mono,
    runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  return { db, ctl, logs, advance: (w, m) => { wall += w; mono += m; } };
}

test('a wall-clock jump that the monotonic clock did not see leaves a lapsed claim alone, and a real lapse is still reclaimed', async () => {
  const { db, ctl, logs, advance } = setup();
  try {
    await ctl.tick(); // first tick: baseline (claim is still fresh)
    advance(300_000, 30_000); // lid closed for 5 minutes: wall moved, the monotonic clock only 30 s
    await ctl.tick();
    assert.equal(db.run('T-1#1').owner, 'other', 'a claim lapsed by a sleep was reclaimed');
    assert.ok(logs.some(m => /clock jump or sleep/.test(m)));
    advance(30_000, 30_000); // still inside the grace
    await ctl.tick();
    assert.equal(db.run('T-1#1').owner, 'other');
    advance(60_000, 60_000); // grace over, claim really lapsed
    await ctl.tick();
    assert.notEqual(db.run('T-1#1').owner, 'other', 'a really lapsed claim was never reclaimed');
  } finally { await ctl.shutdown?.({ grace: 100 }); }
});
