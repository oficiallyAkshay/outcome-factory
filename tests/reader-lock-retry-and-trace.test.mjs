// A transient 'database is locked' is retried inside the reading, counts as a skipped reading (never a difference or a bad reading), and
// never a fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialGuard } from '../src/trial.mjs';
import { runChangesTrial } from '../src/trial-changes.mjs';
import { keepReading } from '../src/front-watch.mjs';
import { open } from '../src/db.mjs';
import { createWatcher } from '../src/api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LOCK = () => new Error('database is locked');
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'lock-trace-'));
  writeFileSync(join(dir, 'board.db'), '');
  const file = join(dir, 'trial.json');
  const g = trialGuard({ file, root });
  g.register();
  return { dir, file, g };
}
const wait = ms => new Promise(r => setTimeout(r, ms));

function stream(rows, opts = {}) {
  const db = open(':memory:', { now: () => 1_000_000, log: () => {} }), faults = [], skips = [];
  const changes = { rows, on: () => faults.length === 0, reading: () => {}, fault: e => faults.push(e.message), skip: e => skips.push(e.message) };
  const w = createWatcher(db, { changes, lockWaitMs: 1, ...opts });
  const res = { write() {}, on: (_, f) => { res.leave = f; }, end() {} };
  w.add(res);
  return { faults, skips, leave: () => { res.leave(); db.close(); }, change: async () => { db.upsertTicket({ id: `S-${Math.random()}`, source: 't', title: 'x', job: 'build' }); await wait(40); } };
}

test('a stream read that meets a lock is retried inside the reading and switches nothing off', async () => {
  let n = 0, armed = false;
  const s = stream(() => { if (armed && n++ < 2) throw LOCK(); return []; }, { lockTries: 5 });
  try { armed = true; await s.change(); await wait(60); assert.deepEqual(s.faults, []); assert.deepEqual(s.skips, [], 'the third try read'); } finally { s.leave(); }
});

test('a stream read whose retries run out is one skipped reading, never a fault', async () => {
  let armed = false;
  const s = stream(() => { if (armed) throw LOCK(); return []; }, { lockTries: 3 });
  try { armed = true; await s.change(); await wait(60); assert.deepEqual(s.faults, []); assert.equal(s.skips.length, 1); } finally { s.leave(); }
});
