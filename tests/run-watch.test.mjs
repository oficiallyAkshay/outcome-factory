// Run watch and hold: silent runs stop as a typed fault, a pause ends running sessions, and the disk guard holds new runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runTree } from '../adapters/exec.mjs';
import { kindOf } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

test('a-silent-run-stops-as-a-typed-fault', async () => {
  // Alive but silent past the limit: its whole tree is killed and the error is of kind 'silent'.
  const t0 = Date.now();
  await assert.rejects(runTree('sh', ['-c', 'echo start; sleep 30'], { timeout: 60_000, silent: 300, grace: 200 }),
    e => e.silent === true && kindOf(e) === 'silent');
  assert.ok(Date.now() - t0 < 5000);
  // Output keeps it alive: a run that speaks more often than the limit is not silent.
  assert.equal(await runTree('sh', ['-c', 'for i in 1 2 3 4; do echo $i; sleep 0.2; done'], { silent: 600 }), '1\n2\n3\n4\n');
});

test('pause-ends-running-sessions', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  // A running session whose job this engine does not hold.
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running'], 'running', { claimUntil: 0 });
  db.upsertTicket({ id: 'T-3', source: 'test', job: 'build', intent: 'open' });
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent: { run: async () => 'ok' } }, paused: true });
  assert.equal(await c.tick(), 0, 'no job starts while paused');
  await c.settle();
  assert.equal(db.run('T-1#1').state, 'cancelled');
  assert.equal(db.ticket('T-1').stage, 'ready', 'a session the pause ended is not a stop');
  assert.equal(db.runsOf('T-3').length, 0);
});

const diskCase = async disk => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  const logs = [];
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'ok' }] } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, code: { ok: async () => 'ok' }, disk, minFreeGb: 5, log: m => logs.push(m) });
  const started = await c.tick();
  await c.settle();
  return { started, logs: logs.join('\n') };
};

test('disk-low-holds-the-claim', async () => {
  const low = await diskCase(() => 2 * 2 ** 30);
  assert.equal(low.started, 0, 'no new run starts on a low disk');
  assert.match(low.logs, /low disk: 2\.0 GB free/);
  assert.equal((await diskCase(() => 50 * 2 ** 30)).started, 1, 'room on the disk: the claim goes ahead');
});

test('disk-unread-holds-the-claim-and-names-its-reason', async () => {
  const unread = await diskCase(() => { throw new Error('EIO'); });
  assert.equal(unread.started, 0, 'an unread disk holds the claim for this pass');
  assert.match(unread.logs, /the disk could not be read: EIO/);
  assert.doesNotMatch(unread.logs, /0(\.0)? GB/, 'an unread disk is never reported as 0 GB');
});

test('disk-guard-reads-the-worktree-volume-not-the-cwd', async () => {
  const { freeBytes } = await import('../src/controller.mjs');
  const { mkdtempSync, statfsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'of-disk-'));
  try {
    const s = statfsSync(dir);
    // a root not made yet falls back to its nearest folder that exists, and the cwd does not matter
    const free = freeBytes(join(dir, 'worktrees.noindex', 'deep'));
    assert.ok(Math.abs(free - s.bavail * s.bsize) < 2 ** 30);
    const was = process.cwd();
    process.chdir('/');
    try {
      const c = createController(open(':memory:'), { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, code: {}, workDir: join(dir, 'x'), minFreeGb: 1e9, log: () => {} });
      assert.ok(c, 'the controller takes a workDir');
    } finally { process.chdir(was); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
