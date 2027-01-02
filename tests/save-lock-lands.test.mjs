// A save of the window sent while a job holds the database's write lock lands within 1 s once the lock frees: the engine tries the lock
// briefly and tries again after a pause, never sitting in it for the full busy wait on its one thread. A lock held past 700 ms is refused 503.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('saves on every route land within 1 s while another connection holds the write lock', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-save-lock-')), path = join(dir, 'work.db');
  const db = open(path, { log: () => {} });
  db.upsertTicket({ id: 'G-1', source: 'test', title: 'outcome', job: 'review', intent: 'open' });
  for (const id of ['K-1', 'K-2']) db.upsertTicket({ id, source: 'test', title: id, job: 'build', parent: 'G-1', outcome: 'G-1', intent: 'open' });
  const srv = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, log: () => {}, tracker: { name: 'test', moveTo: async () => true, block: async () => {}, unblock: async () => {} } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = (method, p, b) => fetch(base + p, { method, headers: { authorization: 'Bearer t' }, body: b && JSON.stringify(b) });
  const other = new DatabaseSync(path);
  const saves = [
    ['POST', '/api/tickets/K-1/notes', { text: 'A note.', key: 'k1' }],
    ['PUT', '/api/tickets/G-1/sign', { signed: true }],
    ['PUT', '/api/tickets/K-2/blockers', { add: ['K-1'] }],
    ['PUT', '/api/outcomes/G-1/place', { order: 7 }],
  ];
  try {
    for (const [method, p, b] of saves) {
      other.exec('BEGIN IMMEDIATE'); // a job in the middle of its write
      const free = setTimeout(() => other.exec('COMMIT'), 250);
      const t0 = performance.now();
      const r = await send(method, p, b);
      const ms = performance.now() - t0;
      clearTimeout(free); try { other.exec('COMMIT'); } catch {}
      assert.ok([200, 201].includes(r.status), `${method} ${p}: ${r.status} ${await r.text()}`);
      assert.ok(ms < 1000, `${method} ${p} took ${ms.toFixed(0)} ms`);
    }
    // A lock held past the wait: the save is refused with 503 inside 1 s and nothing is half written.
    other.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    const r = await send('POST', '/api/tickets/K-1/notes', { text: 'Another.', key: 'k2' });
    const ms = performance.now() - t0;
    other.exec('ROLLBACK');
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'save_refused');
    assert.ok(ms < 1000, `the refusal took ${ms.toFixed(0)} ms`);
    assert.ok([200, 201].includes((await send("POST", "/api/tickets/K-1/notes", { text: "Another.", key: "k2" })).status), "sent again, it lands");
  } finally { try { other.exec('ROLLBACK'); } catch {} other.close(); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
