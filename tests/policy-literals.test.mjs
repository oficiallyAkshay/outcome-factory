// The one policy has no second copy: the cancel-kill wake, the start-fail wait and the claim length read the policy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { assertValid } from '../src/schema.mjs';

test('a job that has not stopped after a cancel is killed once the policy cancel-kill wait has passed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cancelkill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'engine.json');
  writeFileSync(config, JSON.stringify({ dir }));
  const file = join(dir, 'work.db');
  const db = open(file);
  t.after(() => db.close());
  db.upsertTicket({ id: 'k', source: 'test', job: 'hang', outcome: 'a' });
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, policy: { ...DEFAULT_POLICY, cancelKill: 300, jobKill: 600_000 }, // the job's own late kill is out of the way: only the controller's wait can end it
    process: { db: file, engine: join(import.meta.dirname, 'fixtures', 'job-engine.mjs'), config } });
  await c.tick();
  const [runId] = c.live();
  for (let i = 0; i < 500 && !existsSync(join(dir, 'pid')); i++) await new Promise(ok => setTimeout(ok, 20));
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} }); // a failed test leaves no job behind
  db.raw.prepare(`UPDATE runs SET state='cancelling' WHERE id=?`).run(runId);
  for (let i = 0; i < 400 && db.run(runId).state !== 'cancelled'; i++) { await c.tick(); await new Promise(ok => setTimeout(ok, 25)); }
  assert.equal(db.run(runId).state, 'cancelled');
  await c.settle();
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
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
