// A job on the other machine that fails (exit 1, any words) holds its own ticket alone: it is no fault of this machine, so a new
// ticket still starts beside it, and its step is tried again after its wait as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteCall } from '../adapters/agent/remote.mjs';

// A job runner whose job ends with exit 1 and words that name no push.
const FAILED = `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('the agent ended with no answer\\n'); process.exit(1); });`;

test('a remote job that exits 1 holds its own ticket, a new ticket still starts, and its step is tried again', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'tracker', title: 't1', job: 'build', intent: 'open' });
  const ran = [];
  const agent = { name: 'x', finish: async () => {}, async run({ ticket }) {
    ran.push(ticket.id);
    if (ticket.id === 'T-1' && ran.filter(id => id === 'T-1').length === 1) await remoteCall({ cmd: [process.execPath, '-e', FAILED], repo: 'app', branch: 'of/T-1', prompt: 'build it', timeoutMin: 1 });
    return { result: 'ok' };
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  await ctl.tick(); await ctl.settle();
  const held = db.runsIn('waiting');
  assert.equal(held.length, 1, 'the failed job holds its run');
  const out = db.waitingStep(held[0].id).output;
  assert.equal(out.kind, 'transient');
  assert.equal(out.remote, true);
  assert.match(out.error, /the job on the other machine failed \(exit 1\): the agent ended with no answer/);
  db.upsertTicket({ id: 'T-2', source: 'tracker', title: 't2', job: 'build', intent: 'open' });
  t += 1000;
  await ctl.tick(); await ctl.settle();
  assert.ok(ran.includes('T-2'), 'the new ticket started beside the held run');
  assert.ok(!String(db.guardReason?.() ?? '').startsWith('held:'), 'no machine-wide hold');
  assert.equal(db.alarms().some(a => a.key === 'engine:outage'), false);
  // The failed step is tried again once its wait has passed, and the run ends.
  assert.equal(ran.filter(id => id === 'T-1').length, 1, 'not before its retry time');
  t = out.retryAt + 1;
  await ctl.tick(); await ctl.settle();
  assert.equal(ran.filter(id => id === 'T-1').length, 2, 'the step ran again');
  assert.equal(db.run(held[0].id).state, 'done');
});
