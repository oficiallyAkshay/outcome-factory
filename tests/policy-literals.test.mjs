// The one policy has no second copy: the cancel-kill wake, the start-fail wait and the claim length read the policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { assertValid } from '../src/schema.mjs';

const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

test('the cancel-kill wake and the kill read the same policy value, with no literal copy of the default', () => {
  const s = src('controller.mjs');
  assert.doesNotMatch(s, /15_001|\?\?\s*15_000|\?\?\s*30_000|START_FAILS\)|2 \*\* n/);
  assert.match(s, /cancelAt \+ pol\('cancelKill'\)/);
});

test('db.claim and db.startRun without a ttl take the policy claim length, not a copy of their own', () => {
  const t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', lane: 'm', rank: 1, parent: null, blockers: [] });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'b', lane: 'm', owner: 'o' });
  assert.equal(db.run('r1').claim_until, t + DEFAULT_POLICY.claimTtl);
});

test('a job that dies before any step wrote waits by the configured step backoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-startwait-'));
  const db = open(join(dir, 'engine.db'));
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  const logs = [];
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { steps: [{ id: 'a', kind: 'code', code: 'noop' }] } },
    code: { noop: () => 1 }, process: { db: dir, engine: join(dir, 'none.mjs') }, policy: { ...DEFAULT_POLICY, stepBackoff: 7000 }, log: m => logs.push(m) });
  await ctl.tick(); await ctl.settle?.();
  assert.ok(logs.some(m => /resumes in 7 s/.test(m)), logs.join('\n'));
});

test('a claim shorter than the heartbeat can survive a busy write is refused by the config schema', () => {
  assert.throws(() => assertValid('config', { limits: { claimTtlSeconds: 5 } }));
  assertValid('config', { limits: { claimTtlSeconds: 15 } });
});
