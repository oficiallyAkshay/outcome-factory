// A job that cannot load the engine (a runbook half written, a read fault) leaves the run as it was and exits 3,
// so the controller's start-failure backoff retries it. Only the controller fails a run, after its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { open } from '../src/db.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('a load failure in the job process does not move the run to failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-loadfault-'));
  const file = join(dir, 'engine.db');
  const eng = join(dir, 'bad-engine.mjs');
  writeFileSync(eng, 'export default async () => { throw new Error("runbook half written"); };\n');
  const db = open(file);
  try {
    db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'build', intent: 'open' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'x' });
    const r = spawnSync(process.execPath, [join(here, '..', 'src', 'job-process.mjs'), '--db', file, '--run', 'T-1#1', '--engine', eng], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 3); // 3, not 2: the controller must tell a load fault from a run's own local fault
    assert.equal(db.run('T-1#1').state, 'running');
  } finally { db.close(); }
});
