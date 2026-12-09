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
  const run = (adapters, step) => builtins({}, adapters).code.shell({ step, ticket: { id: 'T-1' } });
  assertValid('runbook', { id: 'r', steps: [{ ...slow, timeout: 1 }] });
  await assert.rejects(run({}, { ...slow, timeout: 1 }), /timed out after 1000 ms/);
  await assert.rejects(run({ policy: resolvePolicy({ stepTimeoutMinutes: 0.01 }) }, slow), /timed out after 600 ms/);
});

test('recovery limits: the event retry ladder, event tries, step backoff, start fails and cancel kill come from the policy', async () => {
  const { open } = await import('../src/db.mjs');
  const { backoff } = await import('../src/runner.mjs');
  const p = resolvePolicy({ eventTries: 8, eventRetrySeconds: [1, 2], stepBackoffSeconds: 2, stepBackoffMaxMinutes: 1, startFails: 9, cancelKillSeconds: 40, jobKillSeconds: 7 });
  assert.deepEqual([p.eventTries, p.eventRetry, p.startFails, p.cancelKill, p.jobKill], [8, [1000, 2000], 9, 40_000, 7000]);
  assert.equal(backoff(1, p.stepBackoff, p.stepBackoffMax), 2000);
  assert.equal(backoff(20, p.stepBackoff, p.stepBackoffMax), 60_000);
  assert.equal(resolvePolicy().eventTries, 5);
  assert.equal(backoff(1), 15_000);
  const dir = mkdtempSync(join(tmpdir(), 'of-ladder-'));
  const db = open(join(dir, 'w.db'));
  try {
    db.addEvent({ key: 'e', source: 't', type: 'x', payload: {} });
    // Six failures survive when the policy allows eight tries; the wait repeats the last ladder value.
    for (let i = 0; i < 7; i++) assert.equal(db.failEvent('e', p.eventTries, p.eventRetry), false);
    const r = db.raw.prepare('SELECT retry_at, handled FROM events WHERE key=?').get('e');
    assert.equal(r.handled, 0);
    assert.ok(r.retry_at - db.now() <= 2000);
    assert.equal(db.failEvent('e', p.eventTries, p.eventRetry), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the limits schema accepts the recovery limits', () => {
  assertValid('config', { limits: { eventTries: 12, eventRetrySeconds: [5, 30], stepBackoffSeconds: 5, stepBackoffMaxMinutes: 30, startFails: 3, cancelKillSeconds: 60, jobKillSeconds: 10 } });
});
