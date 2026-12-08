import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { resolvePolicy } from '../src/policy.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

test('the adapter reports its effective limit for a step: step, then config, then the policy', () => {
  const policy = resolvePolicy({ stepTimeoutMinutes: 10 });
  assert.equal(cliAgent({ policy, run: async () => '' }).limitMs({}), 600_000);
  assert.equal(cliAgent({ policy, timeout: 10800, run: async () => '' }).limitMs({}), 10_800_000);
  assert.equal(cliAgent({ policy, timeout: 10800, run: async () => '' }).limitMs({ timeout: 5 }), 5000);
});

test('the runner bounds an agent step by the adapter limit, not a literal, and aborts the agent when the bound fires', async () => {
  const db = open();
  const policy = resolvePolicy({ killGraceSeconds: 0.05 });
  let signal, timer;
  const agent = {
    limitMs: () => 200,
    run: ctx => { signal = ctx.signal; return new Promise(r => { timer = setTimeout(() => r({ status: 'done', result: 'x' }), 2000); }); },
    finish: async () => {},
  };
  const runbook = { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] };
  const t0 = Date.now();
  try {
    await runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, adapters: { agent }, policy }).catch(() => {});
    assert.ok(Date.now() - t0 < 1500, 'bound fired from the adapter limit');
    assert.ok(signal?.aborted, 'the agent was told to stop');
  } finally { clearTimeout(timer); }
});
