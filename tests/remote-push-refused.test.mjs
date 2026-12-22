// A job on the other machine whose push its branch's remote refused (the branch moved while it ran) holds its own ticket alone:
// it is no machine-wide fault, so a new ticket still starts beside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteCall } from '../adapters/agent/remote.mjs';

// A job runner whose job ends with the words git gives for a refused push, and exit 1.
const REFUSED = `process.stdin.resume(); process.stdin.on('end', () => {
  process.stderr.write('To example.invalid:team/app.git\\n ! [rejected]        HEAD -> of/T-1 (fetch first)\\nerror: failed to push some refs to example.invalid:team/app.git\\nhint: Updates were rejected because the remote contains work that you do not have locally.\\n');
  process.exit(1);
});`;

test('a remote job whose push was refused holds its own ticket, and a new ticket still starts', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'tracker', title: 't1', job: 'build', intent: 'open' });
  const ran = [];
  const agent = { name: 'x', finish: async () => {}, async run({ ticket }) {
    ran.push(ticket.id);
    if (ticket.id === 'T-1') await remoteCall({ cmd: [process.execPath, '-e', REFUSED], repo: 'app', branch: 'of/T-1', prompt: 'build it', timeoutMin: 1 });
    return { result: 'ok' };
  } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 2 }], slots: 2, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  await ctl.tick(); await ctl.settle();
  const held = db.runsIn('waiting');
  assert.equal(held.length, 1, 'the refused push holds its run');
  assert.equal(db.waitingStep(held[0].id).output.remote, true);
  db.upsertTicket({ id: 'T-2', source: 'tracker', title: 't2', job: 'build', intent: 'open' });
  t += 1000;
  await ctl.tick(); await ctl.settle();
  assert.ok(ran.includes('T-2'), 'the new ticket started beside the held run');
  assert.ok(!String(db.guardReason?.() ?? '').startsWith('held:'), 'no machine-wide hold');
  assert.equal(db.alarms().some(a => a.key === 'engine:outage'), false);
});
