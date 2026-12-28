import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Wait on the state wanted, not on a fixed count of sleeps: a loaded runner may start the child and the group watcher late.
const until = async (fn, ms = 30_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await new Promise(r => setTimeout(r, 100)); } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('an exec child group ends when its job is killed with SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-exec-'));
  const pidFile = join(dir, 'child.pid');
  const url = new URL('../adapters/exec.mjs', import.meta.url).href;
  const code = `import { exec } from ${JSON.stringify(url)};
exec('sh', ['-c', 'echo $$ > ' + ${JSON.stringify(pidFile)} + '; sleep 120']).catch(() => {});`;
  const job = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  const child = await until(() => { try { return Number(readFileSync(pidFile, 'utf8').trim()) || undefined; } catch {} });
  assert.ok(child, 'child started');
  try {
    assert.ok(alive(child));
    job.kill('SIGKILL');
    const gone = await until(() => !alive(child));
    assert.ok(gone, 'exec child still running after its job was killed');
  } finally { try { process.kill(-child, 'SIGKILL'); } catch {} try { job.kill('SIGKILL'); } catch {} }
});

test('an exec child group is in the registry that killAgents reads, until it exits', async () => {
  const { groups } = await import('../adapters/group-track.mjs');
  const { exec } = await import('../adapters/exec.mjs');
  const run = exec('sh', ['-c', 'sleep 1']);
  assert.equal(groups.size, 1);
  await run;
  assert.equal(groups.size, 0);
});
