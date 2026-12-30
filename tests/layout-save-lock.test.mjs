// A layout save sent while a job holds the database's write lock is confirmed within 1 s, lands once the lock frees, and a refused save
// still answers 409 and keeps the old layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('a layout save is confirmed within 1 s while another process holds the write lock', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-layout-lock-')), path = join(dir, 'work.db');
  const db = open(path, { log: () => {} });
  const srv = createApi(db, { token: 't', lanes: [{ id: 'm', catchAll: true, slots: 4 }], slots: 4, log: () => {} }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/streams/m/layout`;
  const put = (p, b) => fetch(`${url}/${p}`, { method: 'PUT', headers: { authorization: 'Bearer t' }, body: JSON.stringify(b) });
  const other = new DatabaseSync(path);
  try {
    other.exec('BEGIN IMMEDIATE'); // a job in the middle of its write
    const t0 = performance.now();
    const r = await put('notes/n1', { w: 200, h: 80, text: 'kept' });
    const ms = performance.now() - t0;
    assert.equal(r.status, 200);
    assert.ok(ms < 1000, `the save took ${ms.toFixed(0)} ms`);
    const bad = await put('notes/n2', { w: 200, h: 80, text: 'x'.repeat(200) });
    assert.equal(bad.status, 409);
    const seen = await (await fetch(url, { headers: { authorization: 'Bearer t' } })).json();
    assert.ok(seen.notes.n1 && !seen.notes.n2, 'the kept note shows and the refused one does not');
    assert.equal(db.layout('m').notes.n1, undefined, 'not written while the lock is held');
    other.exec('COMMIT');
    for (let i = 0; i < 40 && !db.layout('m').notes.n1; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(db.layout('m').notes.n1.text, 'kept', 'written once the lock freed');
  } finally { try { other.exec('ROLLBACK'); } catch {} other.close(); srv.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
