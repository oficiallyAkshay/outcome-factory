// A ticket list page that the front has read is answered from what it holds while its reader threads are busy or building, never by a
// wait for the reader or a fall-back to the engine (the slow list reads at 4 or more jobs, 2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'held-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a list page that is no longer kept is answered from the held copy while the readers are busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hb-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 20_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (let n = 7; n < 40; n++) assert.equal((await call(fro, `/api/tickets?limit=${n}&offset=0`)).status, 200); // more forms than the front keeps: the first is no longer kept
    await wait(300);
    for (let i = 0; i < 4; i++) front.holdReader(i, 4000, true);
    const a = await call(fro, '/api/tickets?limit=7&offset=0');
    assert.equal(a.status, 200);
    // 1 s is far under the 4 s the readers are held for; a loaded runner answered in 121 ms and failed a 100 ms bound.
    assert.ok(a.ms < 1000,`the list read waited ${a.ms.toFixed(0)} ms behind a busy reader`);
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
