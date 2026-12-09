// A machine-wide fault holds one run per slot, not the whole ready backlog; recovery starts no more than the slots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('an outage holds one run per slot and recovery starts one', async () => {
  let t = 1_000_000_000_000, down = true, calls = 0, inflight = 0, peak = 0;
  const db = open(':memory:', { now: () => t });
  for (let i = 1; i <= 5; i++) db.upsertTicket({ id: `T-${i}`, source: 'tracker', title: `t${i}`, job: 'build', intent: 'open' });
  const agent = { name: 'x', finish: async () => {}, async run() {
    calls++; inflight++; peak = Math.max(peak, inflight);
    await new Promise(r => setTimeout(r, 5)); inflight--;
    if (down) throw Object.assign(new Error('fetch failed: getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' });
    return { result: 'ok' };
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  for (let i = 0; i < 6; i++) { await ctl.tick(); await ctl.settle(); t += 1000; }
  assert.equal(db.runsIn('waiting').length, 1, 'one slot, one held run');
  assert.equal(calls, 1, 'no other ticket reached the agent');
  down = false; calls = 0; peak = 0; t += 20 * 60_000;
  await ctl.tick(); await ctl.settle();
  assert.ok(peak <= 1, `recovery runs at most the slots, saw ${peak}`);
});
