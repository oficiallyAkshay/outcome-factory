// A reviewer's verdict that quotes a page's login text is typed by what threw it: never a machine fault, never a wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { classify, isMachineFault } from '../src/error-kind.mjs';
import { MATCH_BACK } from '../src/design-gate.mjs';
import { runJob } from '../src/runner.mjs';
import { time } from '../src/until.mjs';

const QUOTE = 'the page says "TikTok refused the saved login. Log in again to see the TikTok figures."';
const verdict = () => MATCH_BACK([QUOTE]);

test('a match verdict that quotes login text is fatal and no machine fault', () => {
  const m = verdict();
  assert.equal(classify({ message: m, sendBack: true }), 'fatal');
  assert.equal(classify(Object.assign(new Error(m), { reask: m })), 'fatal');
  assert.equal(classify(new Error(m)), 'fatal');
  assert.equal(isMachineFault({ message: m, sendBack: true }), false);
  assert.equal(isMachineFault({ message: m }), false);
});

test('a real lost Claude login is still a machine fault', () => {
  assert.equal(isMachineFault({ message: 'Please run /login', claudeAuth: true }), true);
  assert.equal(isMachineFault({ message: 'Not logged in. Please log in again.' }), true);
  assert.equal(classify(new Error('Not logged in. Please log in again.')), 'transient');
});

test('the match step goes back to the build with the faults, and waits for nothing', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'design', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'design' });
  const runbook = { id: 'design', steps: [{ id: 'draw', kind: 'agent', index: 'i.md' }, { id: 'matched', kind: 'code', run: 'matched', onFail: 'draw' }] };
  const code = { matched: () => { const m = verdict(); throw Object.assign(new Error(m), { reask: m }); } };
  const agent = { name: 'x', finish: async () => {}, run: async () => ({ result: 'ok' }) };
  await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), code, waits: {}, adapters: { agent }, rules: {} }).catch(() => {});
  assert.ok(!db.waitingStep('T-1#1'), 'the step is not held as a wait');
});

const start = (db, agent, n = 2) => createController(db, { lanes: [{ id: 'm', catchAll: true, slots: n }], slots: n,
  runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } }, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
async function tickWith(error, extra = {}, n = 2) {
  let t = 1_000_000_000_000, calls = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'tracker', title: 'a', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'T-2', source: 'tracker', title: 'b', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['new', 'running'], 'waiting');
  db.setStep('T-1#1', 'make', 'waiting', { retryAt: t + 3_600_000, tries: 1, faults: 1, kind: 'transient', error, until: time(t + 3_600_000), ...extra });
  const agent = { name: 'x', finish: async () => {}, async run() { calls++; return { result: 'ok' }; } };
  const ctl = start(db, agent, n);
  for (let i = 0; i < 3; i++) { await ctl.tick(); await ctl.settle(); t += 1000; }
  return { calls, guard: db.guardReason() };
}

test('a stored wait with a verdict that quotes login text holds no other ticket', async () => {
  const r = await tickWith(verdict());
  assert.ok(!/whole machine|outage/.test(String(r.guard)), `no hold: ${r.guard}`);
  assert.ok(r.calls > 0, 'T-2 started');
});

test('a stored wait for a real lost Claude login still holds every start', async () => {
  const r = await tickWith('Not logged in. Please log in again.', { auth: true }, 1);
  assert.match(String(r.guard), /whole machine/);
  assert.equal(r.calls, 0);
});
