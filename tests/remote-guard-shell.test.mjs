import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GUARD, GUARD_MARK } from '../adapters/agent/remote.mjs';

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = async (f, n = 80) => { for (let i = 0; i < n; i++) { if (f()) return true; await new Promise(r => setTimeout(r, 100)); } return f(); };

// The guard of a remote step held a node process (about 50 MB) for the whole step: it is a shell, and still ends the command and
// cancels the job there once the job's process is gone.
test('the remote guard is a shell that ends the command and cancels the job when the job is gone', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rg-')), idFile = join(dir, 'job'), seen = join(mkdtempSync(join(tmpdir(), 'of-rg-seen-')), 'cancelled'); // the guard removes the folder of the id file
  writeFileSync(idFile, 'job-7');
  const job = spawn('sleep', ['120'], { stdio: 'ignore' });
  const client = spawn('sleep', ['120'], { stdio: 'ignore', detached: true });
  const cancel = join(dirname(seen), 'cancel.sh');
  writeFileSync(cancel, `#!/bin/sh\necho "$1 $2" > ${JSON.stringify(seen)}\n`);
  const guard = spawn('/bin/sh', ['-c', GUARD, GUARD_MARK, String(job.pid), String(client.pid), idFile, '/bin/sh', cancel], { stdio: 'ignore', detached: true });
  try {
    await new Promise(r => setTimeout(r, 1300));
    assert.ok(alive(client.pid) && alive(guard.pid), 'while the job runs nothing is touched');
    job.kill('SIGKILL');
    assert.ok(await wait(() => !alive(client.pid)), 'the command ended');
    assert.ok(await wait(() => existsSync(seen)), 'the job was cancelled');
    assert.equal(readFileSync(seen, 'utf8').trim(), 'cancel job-7');
    assert.ok(await wait(() => !existsSync(idFile)), 'its folder is gone');
  } finally { for (const p of [job, client, guard]) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} try { p.kill('SIGKILL'); } catch {} } }
});

test('the remote guard leaves when the command is done', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rg-')), idFile = join(dir, 'job');
  const job = spawn('sleep', ['120'], { stdio: 'ignore' });
  const client = spawn('sleep', ['0.2'], { stdio: 'ignore' });
  const guard = spawn('/bin/sh', ['-c', GUARD, GUARD_MARK, String(job.pid), String(client.pid), idFile, 'true'], { stdio: 'ignore' });
  try {
    assert.ok(await wait(() => guard.exitCode !== null, 80), 'the guard ended');
    assert.ok(alive(job.pid), 'the job is left alone');
  } finally { job.kill('SIGKILL'); guard.kill('SIGKILL'); }
});
