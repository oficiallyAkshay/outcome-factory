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

// A replay of a review run that broke four times with "cswap exited null": the agent ran an engine test, that test started a
// command through exec, and when the test ended its group watcher swept the job's tag it had only inherited, which killed the
// agent itself. A process ends only the tag it made; the agent lives on and gives its RESULT line.
test('a command that inherited the job tag never ends the job\'s agent when it exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-inherited-')), said = join(dir, 'said.txt');
  const nested = `import { exec } from ${url('exec.mjs')};\nawait exec('sh', ['-c', 'true']);`;
  const agent = `const { execFileSync } = require('child_process');
execFileSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(nested)}], { stdio: 'ignore' });
setTimeout(() => console.log('RESULT: {"status":"done"}'), 1500);`;
  const code = `import { exec } from ${url('exec.mjs')};
import { tagJob } from ${url('group-track.mjs')};
import { writeFileSync } from 'node:fs';
tagJob();
let out;
try { out = await exec(process.execPath, ['-e', ${JSON.stringify(agent)}]); } catch (e) { out = e.message; }
writeFileSync(${JSON.stringify(said)}, out);`;
  const job = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore', detached: true });
  try {
    await new Promise(ok => job.on('exit', ok));
    assert.equal(readFileSync(said, 'utf8').trim(), 'RESULT: {"status":"done"}');
  } finally { try { process.kill(-job.pid, 'SIGKILL'); } catch {} }
});
