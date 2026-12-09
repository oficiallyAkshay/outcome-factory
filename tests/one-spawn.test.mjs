// One way to start and stop a process tree: an abort reaches the agent's group, and a takeover or a lost heartbeat
// stops the old job instead of leaving two writers in one worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runTree, exec } from '../adapters/exec.mjs';
import { open } from '../src/db.mjs';
import { executeRun } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { startOf } from '../src/proc-start.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('an abort signal kills the whole group of a runTree call and settles it', async () => {
  const ac = new AbortController();
  let pid;
  const run = runTree('sh', ['-c', 'sleep 30 & echo $!; wait'], { timeout: 60_000, onStdout: d => (pid ??= Number(String(d).trim())), signal: ac.signal });
  for (let i = 0; i < 50 && !pid; i++) await sleep(50);
  assert.ok(pid > 0);
  ac.abort();
  await assert.rejects(run, e => e.aborted === true);
  await sleep(150);
  assert.equal(alive(pid), false, 'the agent process kept running after the abort');
  await assert.rejects(runTree('sh', ['-c', 'echo x'], { signal: ac.signal }), e => e.aborted === true);
});

test('a command that prints more than the cap ends with a bounded tail of its output', async () => {
  const script = 'const b = "x".repeat(1 << 20); for (let i = 0; i < 40; i++) process.stdout.write(b); process.stdout.write("END");';
  const out = await exec('node', ['-e', script], { timeout: 60_000 });
  assert.ok(out.length <= DEFAULT_POLICY.outputCap * 256, `kept ${out.length} characters`);
  assert.ok(out.endsWith('END'));
});

test('a takeover stops the group of the earlier job that the run row names', async () => {
  const old = spawn('sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
  try {
    const db = open(':memory:');
    db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
    assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'old' }));
    db.setJob('T-1#1', old.pid, startOf(old.pid));
    db.raw.prepare(`UPDATE runs SET claim_until=1 WHERE id='T-1#1'`).run();
    const logs = [];
    const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, owner: 'new', log: m => logs.push(m),
      runbooks: { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } }, code: { a: () => 1 } });
    await ctl.tick();
    await sleep(200);
    assert.equal(db.run('T-1#1').owner, 'new');
    assert.equal(alive(old.pid) && old.exitCode === null && old.signalCode === null, false, 'the earlier job is still running');
    await ctl.shutdown({ grace: 100 });
  } finally { try { process.kill(-old.pid, 'SIGKILL'); } catch {} }
});

test('a job whose heartbeat cannot renew for a whole ttl counts its claim as lost', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-2', source: 'test', title: 't', job: 'build', intent: 'open' });
  assert.ok(db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' }));
  let lost = 0, release, calls = 0;
  const gate = new Promise(ok => (release = ok));
  const renew = db.renewClaim;
  db.renewClaim = (...a) => { if (calls++ === 0) return renew(...a); throw new Error('database is locked'); };
  const job = executeRun(db, 'T-2#1', { runbooks: { build: { id: 'build', steps: [{ id: 'a', kind: 'code', run: 'a' }] } }, code: { a: () => gate } },
    { ttl: 300, beat: 30, onLost: () => { lost++; } });
  await sleep(150);
  assert.equal(lost, 0, 'a short failure is not a lost claim');
  await sleep(450);
  assert.equal(lost, 1, 'the job was told it lost the claim');
  release(1);
  assert.equal((await job).state, 'lost');
});
