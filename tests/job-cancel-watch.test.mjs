// A cancel asked for from another process reaches a long-running job at once, not on its poll clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { open } from '../src/db.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a job that has run for a while sees a cancel from another process in under a second', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cancelwatch-'));
  const file = join(dir, 'engine.db');
  const db = open(file);
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
  const child = spawn(process.execPath, [join(here, '..', 'src', 'job-process.mjs'), '--db', file, '--run', 'T-1#1',
    '--engine', join(here, 'fixtures', 'hang-engine.mjs'), '--kill-grace', '200'], { stdio: 'ignore', detached: true });
  let exited = null;
  child.on('exit', () => { exited = Date.now(); });
  try {
    // Wait until the job runs its step (it records its pid then; a loaded runner can take seconds to start it), then past
    // its first poll (1 s); the next is 30 s later, so only the wake file can stop it in time.
    for (let i = 0; i < 400 && exited == null && !db.run('T-1#1')?.job_pid; i++) await sleep(50);
    assert.ok(db.run('T-1#1')?.job_pid, 'the job never started its step');
    await sleep(1200);
    assert.equal(exited, null, 'the job ended before the cancel');
    const at = Date.now();
    assert.ok(db.moveRun('T-1#1', ['running'], 'cancelling'));
    for (let i = 0; i < 80 && exited == null; i++) await sleep(50);
    assert.ok(exited != null, 'the job never stopped');
    assert.ok(exited - at < 1500, `the job took ${exited - at} ms to stop`);
  } finally {
    if (exited == null) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    db.close();
  }
});
