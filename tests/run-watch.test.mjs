// Run watch and hold: silent runs stop as a typed fault, a pause ends running sessions, and host clean-up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runTree } from '../adapters/exec.mjs';
import { kindOf } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { MERGE_LATER, failedTestsIn, failedLogTail } from '../adapters/github.mjs';
import { builtins } from '../src/steps.mjs';

test('a-silent-run-stops-as-a-typed-fault', async () => {
  // Alive but silent past the limit: its whole tree is killed and the error is of kind 'silent'.
  const t0 = Date.now();
  await assert.rejects(runTree('sh', ['-c', 'echo start; sleep 30'], { timeout: 60_000, silent: 300, grace: 200 }),
    e => e.silent === true && kindOf(e) === 'silent');
  assert.ok(Date.now() - t0 < 5000);
  // Output keeps it alive: a run that speaks more often than the limit is not silent.
  assert.equal(await runTree('sh', ['-c', 'for i in 1 2 3 4; do echo $i; sleep 0.2; done'], { silent: 600 }), '1\n2\n3\n4\n');
});

test('pause-ends-running-sessions-and-disarms-armed-merges', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  // A running session whose job this engine does not hold, and a run that waits on its armed merge.
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running'], 'running', { claimUntil: 0 });
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  db.setStep('T-2#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/7');
  db.setPr('T-2#1', 7);
  db.setStep('T-2#1', 'build/arm', 'done', 'armed');
  db.setStep('T-2#1', 'build/merged', 'waiting', { wake: ['pr.merged'], until: { kind: 'event', events: ['pr.merged'] } });
  db.moveRun('T-2#1', ['running'], 'waiting');
  db.upsertTicket({ id: 'T-3', source: 'test', job: 'build', intent: 'open' });
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const agent = { run: async () => 'ok' };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent, github }, paused: true });
  assert.equal(await c.tick(), 0, 'no job starts while paused');
  await c.settle();
  assert.equal(db.run('T-1#1').state, 'cancelled');
  assert.equal(db.ticket('T-1').stage, 'ready', 'a session the pause ended is not a stop');
  assert.deepEqual(disarmed, [7]);
  assert.equal(db.step('T-2#1', 'build/arm').output, MERGE_LATER, 'the merged wait arms it again after the pause');
  assert.equal(db.runsOf('T-3').length, 0);
  // A second paused tick disarms nothing twice.
  await c.tick();
  assert.deepEqual(disarmed, [7]);
});

test('pause-disarms-the-merge-of-a-run-it-withdraws', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  // A run that is 'running' (re-checking its merge wait) while its pull request is armed.
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/9');
  db.setPr('T-1#1', 9);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.moveRun('T-1#1', ['running'], 'running', { claimUntil: 0 });
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true });
  await c.tick();
  await c.settle();
  assert.equal(db.run('T-1#1').state, 'cancelled');
  assert.deepEqual(disarmed, [9], 'its pull request is disarmed in the pause');
  assert.equal(db.step('T-1#1', 'build/arm').output, MERGE_LATER);
  // The run ended cancelled in the same pause: its pull request is disarmed once more, since a job's in-flight arm may have landed.
  await c.tick();
  assert.deepEqual(disarmed, [9, 9]);
  await c.tick();
  assert.deepEqual(disarmed, [9, 9], 'and only once in the ended state');
});

test('pause-disarms-a-pull-request-whose-arm-step-holds-no-armed-record', async () => {
  // The arm step read MERGE_LATER and the wait armed on GitHub itself; or a redo erased the arm output.
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  for (const [i, out] of [[1, MERGE_LATER], [2, null]]) {
    db.upsertTicket({ id: `T-${i}`, source: 'test', job: 'build', intent: 'open' });
    db.startRun({ id: `T-${i}#1`, ticket: `T-${i}`, job: 'build' });
    db.setStep(`T-${i}#1`, 'build/open', 'done', `https://example.invalid/o/r/pull/${i}0`);
    db.setPr(`T-${i}#1`, Number(`${i}0`));
    db.setStep(`T-${i}#1`, 'build/arm', out === null ? 'redo' : 'done', out);
    db.setStep(`T-${i}#1`, 'build/merged', 'waiting', { wake: ['pr.merged'], until: { kind: 'event', events: ['pr.merged'] } });
    db.moveRun(`T-${i}#1`, ['running'], 'waiting');
  }
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true });
  await c.tick();
  await c.settle();
  assert.deepEqual(disarmed.sort(), [10, 20]);
  await c.tick();
  assert.deepEqual(disarmed.sort(), [10, 20], 'a second paused tick disarms nothing twice');
});

test('a-cancelled-required-check-runs-again-up-to-three-times', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  const url = 'https://example.invalid/o/r/actions/runs/42/job/9';
  const reruns = [];
  const hub = { pr: async () => ({ state: 'open', checks: { failing: ['test'], pending: [], cancelled: [url] } }), rerun: async u => reruns.push(u), checks: async () => ({ state: 'fail', failing: ['test'], pending: [] }) };
  const { waits } = builtins({ github: hub });
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { open: 'https://example.invalid/o/r/pull/7' }, step: {} };
  // Each of the first three cancels runs the check again and the wait goes on; a fourth fails as checks failed.
  for (let i = 1; i <= 3; i++) {
    assert.equal(await waits['github.pr.merged'](ctx), false);
    assert.deepEqual(reruns, Array(i).fill(url));
  }
  await assert.rejects(waits['github.pr.merged'](ctx), e => kindOf(e) === 'checks-failed');
  assert.equal(reruns.length, 3);
});

test('a-failed-rerun-call-does-not-spend-the-rerun', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  const url = 'https://example.invalid/o/r/actions/runs/42/job/9';
  let calls = 0;
  const hub = { pr: async () => ({ state: 'open', checks: { failing: ['test'], pending: [], cancelled: [url] } }), rerun: async () => { if (++calls === 1) throw new Error('transient'); }, checks: async () => ({ state: 'fail', failing: ['test'], pending: [] }) };
  const { waits } = builtins({ github: hub });
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { open: 'https://example.invalid/o/r/pull/7' }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), /transient/);
  assert.equal(await waits['github.pr.merged'](ctx), false);
  assert.equal(calls, 2);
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

test('pause-disarms-an-ended-run-once', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', { url: 'https://example.invalid/o/r/pull/5' });
  db.setPr('T-1#1', 5);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.moveRun('T-1#1', ['running'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('T-1#1', ['cancelling'], 'cancelled');
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true });
  await c.tick();
  await c.tick();
  await c.tick();
  assert.deepEqual(disarmed, [5], 'an ended run is disarmed once, never again');
});

test('a-tracker-cancel-of-a-waiting-run-disarms-its-armed-merge', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/5');
  db.setPr('T-1#1', 5);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.setStep('T-1#1', 'build/merged', 'waiting', { wake: ['pr.merged'], until: { kind: 'event', events: ['pr.merged'] } });
  db.moveRun('T-1#1', ['running'], 'waiting');
  db.setIntent('T-1', 'cancelled');
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 3 }], slots: 3, runbooks, adapters: { agent: { run: async () => 'ok' }, github } });
  await c.tick();
  await c.settle();
  assert.equal(db.run('T-1#1').state, 'cancelled');
  assert.deepEqual(disarmed, [5], 'the cancelled run leaves no armed merge');
  await c.tick();
  assert.deepEqual(disarmed, [5], 'it is disarmed once');
});

test('a-disarm-that-keeps-failing-is-given-up-after-five-tries-with-one-alarm', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/4');
  db.setPr('T-1#1', 4);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.moveRun('T-1#1', ['running'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('T-1#1', ['cancelling'], 'cancelled');
  let calls = 0;
  const github = { disarmMerge: async () => { calls++; throw new Error('no such repo'); } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true, log: () => {} });
  for (let i = 0; i < 9; i++) await c.tick();
  await c.settle();
  assert.equal(calls, 5, 'five tries, then the run leaves the scan');
  assert.equal(db.alarms().filter(a => a.key === 'disarm:T-1#1:build/arm').length, 1);
});

test('a-transient-disarm-fault-never-gives-up-the-merge-and-waits-for-its-retry-time', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/4');
  db.setPr('T-1#1', 4);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.moveRun('T-1#1', ['running'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('T-1#1', ['cancelling'], 'cancelled');
  let calls = 0, fail = true;
  const github = { disarmMerge: async () => { calls++; if (fail) { const e = new Error('rate limit low'); e.rateLimited = true; e.retryAt = t + 60_000; throw e; } } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true, log: () => {} });
  for (let i = 0; i < 12; i++) await c.tick();
  assert.equal(calls, 1, 'no try before the retry time');
  for (let i = 0; i < 12; i++) { t += 61_000; await c.tick(); }
  assert.ok(calls >= 12, 'a transient fault is retried with no cap');
  assert.equal(db.alarms().length, 0, 'no alarm and no give-up');
  assert.equal(db.meta('disarmed:T-1#1'), null);
  fail = false; t += 24 * 3600_000;
  await c.tick();
  assert.equal(Number(db.meta('disarmed:T-1#1')), 1, 'it is disarmed once the fault clears');
});

test('a-disarm-that-succeeds-clears-its-transient-fault-count', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/4');
  db.setPr('T-1#1', 4);
  db.setStep('T-1#1', 'build/arm', 'done', 'armed');
  db.moveRun('T-1#1', ['running'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('T-1#1', ['cancelling'], 'cancelled');
  let fail = true;
  const github = { disarmMerge: async () => { if (fail) { const e = new Error('rate limit low'); e.rateLimited = true; throw e; } } };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true, log: () => {} });
  for (let i = 0; i < 4; i++) { await c.tick(); t += 24 * 3600_000; }
  assert.ok(db.alarmed('disarmwait:T-1#1').count >= 1);
  fail = false;
  await c.tick();
  assert.equal(Number(db.meta('disarmed:T-1#1')), 1);
  assert.equal(db.alarmed('disarmwait:T-1#1').count, 0, 'the fault count does not outlive the disarm');
});

test('a-live-run-disarmed-in-a-pause-is-disarmed-again-when-it-ends-cancelled', async () => {
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.setStep('T-1#1', 'build/open', 'done', 'https://example.invalid/o/r/pull/4');
  db.setPr('T-1#1', 4);
  db.moveRun('T-1#1', ['running'], 'waiting');
  const disarmed = [];
  const github = { disarmMerge: async n => disarmed.push(n) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent: { run: async () => 'ok' }, github }, paused: true, log: () => {} });
  await c.tick();
  assert.deepEqual(disarmed, [4], 'disarmed while live');
  // The job's in-flight arm lands after the disarm; the run then ends cancelled.
  db.moveRun('T-1#1', ['waiting'], 'cancelling', { reason: 'withdrawn' });
  db.moveRun('T-1#1', ['cancelling'], 'cancelled');
  await c.tick();
  assert.deepEqual(disarmed, [4, 4], 'disarmed again in the ended state');
  await c.tick();
  assert.deepEqual(disarmed, [4, 4], 'and only once there');
});

// Replay of a live run (OSS-4782): the gate failed because its test legs were cancelled, the cancel reruns were spent, and two fix
// rounds could not cure it. The wait now runs the jobs again and holds as a transient fault: no checks-failed, no fix round.
test('a gate cut off by cancelled test legs runs again and holds as transient, never as checks failed', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  let reruns = 0;
  const failedLog = '== gate\ngate failed: scope=success test=cancelled test-mac=cancelled pack=success kind=success note=success\nProcess completed with exit code 1.';
  const hub = { pr: async () => ({ state: 'open', checks: { failing: ['gate'], pending: [], cancelled: [] } }), checks: async () => ({ state: 'fail', failing: ['gate'], pending: [] }),
    failedTests: async () => [], failedLog: async () => failedLog, rerunFailed: async () => { reruns++; } };
  const { waits } = builtins({ github: hub });
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { open: 'https://example.invalid/o/r/pull/7' }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), e => kindOf(e) === 'transient' && !e.checksFailed);
  assert.equal(reruns, 1);
});

// Replay of a live run (OSS-4685, pull request 922): every leg of the gate was cancelled, the gate said so in its log with the
// script line before it, and two fix rounds were sent for a branch that had no fault. The gate runs again and the step holds as transient.
test('a gate whose every leg was cancelled, replayed from its run record, runs again and never asks for a fix round', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  let reruns = 0;
  const failedLog = ['== gate',
    'if [ "cancelled" = success ] && [ "cancelled" = success ] && [ "cancelled" = success ] && { [ "pull_request" != pull_request ] || { [ "success" = success ] && [ "cancelled" = success ]; }; }; then exit 0; fi',
    'echo "gate failed: scope=cancelled test=cancelled pack=cancelled kind=success note=cancelled"; exit 1',
    'shell: /usr/bin/bash -e {0}',
    'gate failed: scope=cancelled test=cancelled pack=cancelled kind=success note=cancelled',
    '##[error]Process completed with exit code 1.'].join('\n');
  const hub = { pr: async () => ({ state: 'open', checks: { failing: ['gate'], pending: [], cancelled: [] } }), checks: async () => ({ state: 'fail', failing: ['gate'], pending: [] }),
    failedTests: async () => [], failedLog: async () => failedLog, rerunFailed: async () => { reruns++; } };
  const { waits } = builtins({ github: hub });
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { open: 'https://example.invalid/o/r/pull/7' }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), e => kindOf(e) === 'transient' && !e.checksFailed && e.kind !== 'checks-failed');
  assert.equal(reruns, 1);
});

// Replay of a live run (OSS-4794, pull request 914): two runs of the gate on one head, the second cut off at its test legs, so its gate failed
// with only cancelled legs while the first run passed. The wait holds as a transient fault and runs the jobs again, with no fix round.
test('a gate that failed with only its test legs cancelled, beside a passing run of the same head, is held as transient', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', intent: 'open' });
  let reruns = 0;
  const failedLog = 'gate\tRun if\techo "gate failed: scope=success test=cancelled pack=success kind=success note=success"; exit 1\ngate failed: scope=success test=cancelled pack=success kind=success note=success\n##[error]Process completed with exit code 1.';
  const hub = { pr: async () => ({ state: 'open', head: 'eadec73', checks: { failing: ['gate'], pending: [], cancelled: [] } }), checks: async () => ({ state: 'fail', failing: ['gate'], pending: [] }),
    failedTests: async () => [], failedLog: async () => failedLog, rerunFailed: async () => { reruns++; } };
  const { waits } = builtins({ github: hub });
  db.setPr('T-2#1', 914);
  const ctx = { db, run: 'T-2#1', ticket: db.ticket('T-2'), outputs: { open: 'https://example.invalid/o/r/pull/914' }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), e => kindOf(e) === 'transient' && !e.checksFailed && /cancelled before they ended/.test(e.message));
  assert.equal(reruns, 1);
});

// Replay of a live run (OSS-4653, pull request 896): every leg of the gate was cancelled, the scope and note legs too, and the
// failed log held the workflow's own command lines beside the echo. The step holds as transient and ends with no question.
test('a gate whose every leg was cancelled runs again and holds as transient, with the live log shape', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  let reruns = 0;
  const row = l => `gate\tRun\t${l}`;
  const raw = [row('if [ "cancelled" = success ] && [ "cancelled" = success ] && { [ "pull_request" != pull_request ] || { [ "cancelled" = success ]; }; }; then exit 0; fi'),
    row('echo "gate failed: scope=cancelled test=cancelled pack=cancelled kind=cancelled note=cancelled"; exit 1'), row('shell: /usr/bin/bash -e {0}'),
    row('gate failed: scope=cancelled test=cancelled pack=cancelled kind=cancelled note=cancelled'), row('##[error]Process completed with exit code 1.')].join('\n');
  const hub = { pr: async () => ({ state: 'open', checks: { failing: ['gate'], pending: [], cancelled: [] } }), checks: async () => ({ state: 'fail', failing: ['gate'], pending: [] }),
    failedTests: async () => failedTestsIn(raw), failedLog: async () => failedLogTail(raw), rerunFailed: async () => { reruns++; } };
  const { waits } = builtins({ github: hub });
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: { open: 'https://example.invalid/o/r/pull/7' }, step: {} };
  await assert.rejects(waits['github.pr.merged'](ctx), e => kindOf(e) === 'transient' && !e.checksFailed);
  assert.equal(reruns, 1);
});
