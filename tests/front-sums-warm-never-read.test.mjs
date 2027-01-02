// A read of cells or meters from a window that never read them before, or not for a long time, is answered within 100 ms even when every
// reader thread is busy: the front keeps these sums warm from its start. Was: a sum no window had read in 5 minutes was cold, and the read waited
// for the reader's first pass (2.2 s live).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'never-read-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('the first read of cells and meters is within 100 ms with every reader thread busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-sn-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    await wait(1500); // no window has read anything yet
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    for (const path of ['/api/cells', '/api/meters']) {
      const a = await call(fro, path);
      assert.equal(a.status, 200);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
