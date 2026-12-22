import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const wait = ms => new Promise(r => setTimeout(r, ms));
const url = n => JSON.stringify(new URL(`../adapters/${n}`, import.meta.url).href);

// A job starts two things that outlive the command that started them: a server left in the command's own group
// (a shell's `&`), and a browser-like process that moves to a session of its own (as a test browser does).
async function leftovers(ending) {
  const dir = mkdtempSync(join(tmpdir(), 'of-leftover-'));
  const inGroup = join(dir, 'group.pid'), ownSession = join(dir, 'session.pid');
  const server = 'setInterval(() => {}, 1000)';
  const escape = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(server)}], { detached: true, stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(ownSession)}, String(c.pid))`;
  const code = `import { exec } from ${url('exec.mjs')};
import { tagJob } from ${url('group-track.mjs')};
tagJob();
await exec('sh', ['-c', 'sleep 120 > /dev/null 2>&1 & echo $! > ${inGroup}']);
await exec(process.execPath, ['-e', ${JSON.stringify(escape)}]);
if (${JSON.stringify(ending)} === 'kill') await new Promise(() => setInterval(() => {}, 1000));
process.exit(${JSON.stringify(ending)} === 'failure' ? 1 : 0);`;
  const job = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore', detached: true });
  const pids = [];
  for (let i = 0; i < 100 && pids.length < 2; i++) {
    await wait(100);
    try { pids[0] = Number(readFileSync(inGroup, 'utf8')) || undefined; pids[1] = Number(readFileSync(ownSession, 'utf8')) || undefined; } catch {}
    if (!pids[0] || !pids[1]) pids.length = 0;
  }
  try {
    assert.equal(pids.length, 2, 'the job started both processes');
    await wait(300); // the job has ended (success or failure) or still runs (kill)
    if (ending === 'kill') job.kill('SIGKILL');
    for (let i = 0; i < 50 && pids.some(alive); i++) await wait(100);
    return pids.filter(alive);
  } finally { for (const p of pids) try { process.kill(p, 'SIGKILL'); } catch {} try { process.kill(-job.pid, 'SIGKILL'); } catch {} }
}

for (const ending of ['success', 'failure', 'kill']) {
  test(`a job that ends by ${ending} leaves none of the processes it started running`, async () => {
    assert.deepEqual(await leftovers(ending), [], 'processes the job started are still running');
  });
}

test('a job tag reaches a command that gets a bare environment', async () => {
  const { tagJob } = await import('../adapters/group-track.mjs');
  const { exec } = await import('../adapters/exec.mjs');
  const before = process.env.OF_JOB_TAG;
  try {
    const tag = tagJob();
    assert.equal((await exec('/bin/sh', ['-c', 'printf %s "$OF_JOB_TAG"'], { bare: true, env: {} })), tag);
  } finally { if (before === undefined) delete process.env.OF_JOB_TAG; else process.env.OF_JOB_TAG = before; }
});
