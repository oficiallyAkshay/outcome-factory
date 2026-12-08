import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('an agent group ends when its job is killed with SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-'));
  const pidFile = join(dir, 'agent.pid');
  const procUrl = new URL('../adapters/agent/proc.mjs', import.meta.url).href;
  const code = `import { runTree } from ${JSON.stringify(procUrl)};
runTree('sh', ['-c', 'echo $$ > ' + ${JSON.stringify(pidFile)} + '; sleep 120'], { timeout: 300000 }).catch(() => {});`;
  const job = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore' });
  let agent;
  for (let i = 0; i < 50 && !agent; i++) {
    await new Promise(r => setTimeout(r, 100));
    try { agent = Number(readFileSync(pidFile, 'utf8').trim()) || undefined; } catch {}
  }
  assert.ok(agent, 'agent started');
  try {
    assert.ok(alive(agent));
    job.kill('SIGKILL');
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { await new Promise(r => setTimeout(r, 100)); gone = !alive(agent); }
    assert.ok(gone, 'agent still running after its job was killed');
  } finally { try { process.kill(-agent, 'SIGKILL'); } catch {} }
});
