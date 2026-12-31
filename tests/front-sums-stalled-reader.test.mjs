// A kept sum or meter reading older than its hold is still sent from memory within 100 ms while its reader thread has not answered the ask for a newer one,
// for cells and meters at 4 or more jobs. Was: the read waited for the reader, 2.2 s live (2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'stalled-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('cells and meters older than their hold are sent from memory while the reader has not answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-st-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 20_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (const path of ['/api/cells', '/api/meters']) assert.equal((await call(fro, path)).status, 200, path);
    await wait(300);
    for (let i = 0; i < 4; i++) front.holdReader(i, 9000);
    await wait(6500); // the copies are older than the 5 s meter hold, and the readers still hold
    for (const path of ['/api/cells', '/api/meters']) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-sum-stale'], '1', path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a reader that had not answered`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
