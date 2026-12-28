import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = async (f, n = 60) => { for (let i = 0; i < n; i++) { let v; try { v = f(); } catch {} if (v) return v; await new Promise(r => setTimeout(r, 100)); } return f(); };

// The job's own watcher holds a node process's 50 MB for nothing: it must be a shell (about 1 MB), and still end the group.
test('the job\'s own watcher is a shell process, and it still ends the group when the job is killed', { skip: process.platform !== 'linux' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wsh-'));
  const pidFile = join(dir, 'child.pid');
  const url = new URL('../adapters/exec.mjs', import.meta.url).href;
  const code = `import { exec } from ${JSON.stringify(url)};
exec('sh', ['-c', 'echo $$ > ' + ${JSON.stringify(pidFile)} + '; sleep 120']).catch(() => {});`;
  const env = { ...process.env }; delete env.OF_WATCHER;
  const job = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore', env });
  const child = await wait(() => Number(readFileSync(pidFile, 'utf8').trim()) || 0);
  assert.ok(child, 'child started');
  const find = () => readdirSync('/proc').filter(d => /^\d+$/.test(d)).find(d => { try { const a = readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0'); return a[a.indexOf('of-group-watcher') + 1] === String(job.pid); } catch { return false; } });
  const w = await wait(find);
  try {
    assert.ok(w, 'a watcher runs');
    assert.notEqual(basename(readlinkSync(`/proc/${w}/exe`)), basename(process.execPath), 'the watcher is not a node process');
    job.kill('SIGKILL');
    assert.ok(await wait(() => !alive(child), 80), 'the group ended with its job');
    assert.ok(await wait(() => !alive(Number(w)), 80), 'the watcher left');
  } finally { try { process.kill(-child, 'SIGKILL'); } catch {} try { job.kill('SIGKILL'); } catch {} try { process.kill(Number(w), 'SIGKILL'); } catch {} }
});
