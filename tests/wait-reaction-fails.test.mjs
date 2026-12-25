// A fault in the reaction to a wait ends in a stored next time on the step that waits, never on a done step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'build', maxRedo: 5 }] };
const waits = { c: () => { throw Object.assign(new Error('checks failed on pull request 4: gate'), { checksFailed: true, kind: 'checks-failed', pr: 4, head: 'aaa' }); } };
const setup = (rerunFailed) => {
  const db = open(':memory:');
  const adapters = { agent: { run: async () => 'built' }, github: { rerunFailed } };
  return { db, go: () => runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters }) };
};

test('a rerun held by the write pace stores its retryAt on the waiting step, then runs once', async () => {
  const calls = [];
  let held = true;
  const { db, go } = setup(async n => { if (held) throw Object.assign(new Error('GitHub writes go out at the engine pace'), { retryAt: Date.now() + 600_000, github: true }); calls.push(n); });
  await go().catch(() => {});
  const out = db.step('r', 'b/checks')?.output;
  assert.equal(db.step('r', 'b/checks')?.state, 'waiting');
  assert.ok(out.retryAt > Date.now() + 500_000, 'the held time is stored');
  assert.equal(db.step('r', 'b/build')?.state, 'done', 'the done step is untouched');
  assert.deepEqual(calls, []);
  held = false;
  db.setStep('r', 'b/checks', 'waiting', { ...out, retryAt: Date.now() - 1, until: { kind: 'time', at: Date.now() - 1 } });
  await go();
  assert.deepEqual(calls, [4]);
});

test('a rerun that throws with no retryAt still leaves a next time on the waiting step', async () => {
  const { db, go } = setup(async () => { throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }); });
  await go().catch(() => {});
  const s = db.step('r', 'b/checks');
  assert.equal(s.state, 'waiting');
  assert.ok(s.output.retryAt > Date.now(), 'a growing wait is stored');
  assert.equal(db.step('r', 'b/build')?.state, 'done');
});

// Each GitHub call in the handling of a wait throws, with and without retryAt: a next time lands on the waiting step, never on a done one.
for (const call of ['behindBase', 'updateBranch', 'rerunFailed', 'rebaseOnly'])
  for (const withAt of [true, false]) {
    test(`${call} throwing ${withAt ? 'with' : 'without'} retryAt leaves a next time on the waiting step`, async () => {
      const fail = async () => { throw Object.assign(new Error('GitHub did not answer'), withAt ? { retryAt: Date.now() + 90_000 } : { code: 'ECONNRESET' }); };
      const db = open(':memory:');
      const github = { rerunFailed: async () => {}, behindBase: async () => true, updateBranch: async () => {}, rebaseOnly: async () => false, [call]: fail };
      const w = { c: () => { throw Object.assign(new Error('checks failed on pull request 4: gate'), { checksFailed: true, kind: 'checks-failed', pr: 4, head: 'aaa' }); } };
      await runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits: w, adapters: { agent: { run: async () => 'built' }, github } }).catch(() => {});
      const s = db.step('r', 'b/checks');
      assert.equal(s.state, 'waiting');
      assert.ok(s.output.retryAt > Date.now() || s.output.until, 'a next time is stored');
      assert.equal(db.step('r', 'b/build')?.state, 'done');
    });
  }
