import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { resolvePolicy } from '../src/policy.mjs';
import { builtins } from '../src/steps.mjs';
import { assertValid } from '../src/schema.mjs';

const cfgWith = (t, extra) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'c.json'), JSON.stringify(extra));
  return loadConfig(join(dir, 'c.json'));
};

test('a limits block in the config sets the policy and unset limits keep their defaults', t => {
  const p = cfgWith(t, { limits: { stepTimeoutMinutes: 90, claimTtlSeconds: 120, transientTries: 10, recheckMinutes: 2, graceSeconds: 5 } }).policy;
  assert.equal(p.stepTimeout, 90 * 60_000);
  assert.equal(p.claimTtl, 120_000);
  assert.equal(p.transientTries, 10);
  assert.equal(p.recheck, 120_000);
  assert.equal(p.grace, 5000);
  assert.equal(p.resumes, 3);
  assert.equal(p.reviewRounds, 3);
  assert.equal(cfgWith(t, {}).policy.stepTimeout, 30 * 60_000);
});

test('an unknown limit is refused', () => {
  assert.throws(() => assertValid('config', { limits: { nope: 1 } }));
});

test('a shell step stops at its own timeout, and otherwise at the policy step timeout', async () => {
  const slow = { id: 's', kind: 'code', run: 'shell', command: 'sleep 5' };
  const run = (adapters, step) => builtins(adapters).code.shell({ step, ticket: { id: 'T-1' } });
  assertValid('runbook', { id: 'r', steps: [{ ...slow, timeout: 1 }] });
  await assert.rejects(run({}, { ...slow, timeout: 1 }), /timed out after 1000 ms/);
  await assert.rejects(run({ policy: resolvePolicy({ stepTimeoutMinutes: 0.01 }) }, slow), /timed out after 600 ms/);
});
