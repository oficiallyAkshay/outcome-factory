// A cell-limit save sent while a job holds the database's write lock is confirmed within 1 s and lands once the lock frees; a refused
// save answers 400 and keeps the old limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { limitOf } from '../adapters/agent/cells.mjs';

const CONFIG = { slots: 6, lanes: [{ id: 'rest', catchAll: true, slots: 6 }], adapters: { agent: { remoteSlots: { cmd: ['runner'], slots: 2, repos: ['priv'] } } } };

test('a cell-limit save is confirmed within 1 s while another process holds the write lock', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-limit-lock-')), path = join(dir, 'work.db'), file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(CONFIG, null, 2) + '\n');
  const cfg = loadConfig(file), db = open(path, { log: () => {} });
  const agent = cliAgent({ run: async () => '', remoteSlots: cfg.adapters.agent.remoteSlots });
  const srv = createApi(db, { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: file, agent, token: 'tok', log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const put = b => fetch(`http://127.0.0.1:${srv.address().port}/api/cells/limits`, { method: 'PUT', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const other = new DatabaseSync(path);
  try {
    assert.equal((await put({ remote: 2 })).status, 200); // seeds the counts with no lock held
    other.exec('BEGIN IMMEDIATE'); // a job in the middle of its write
    const t0 = performance.now();
    const r = await put({ remote: 1 });
    const ms = performance.now() - t0;
    assert.equal(r.status, 200);
    assert.ok(ms < 1000, `the save took ${ms.toFixed(0)} ms`);
    const bad = await put({ remote: -1 });
    assert.equal(bad.status, 400);
    other.exec('COMMIT');
    for (let i = 0; i < 40 && limitOf(db, 'remote', 2) !== 1; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(limitOf(db, 'remote', 2), 1, 'written once the lock freed');
    assert.equal((await put({ remote: -1 })).status, 400);
    assert.equal(limitOf(db, 'remote', 2), 1, 'a refused save keeps the old limit');
  } finally { try { other.exec('ROLLBACK'); } catch {} other.close(); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
