// A block of 2 s in the work that answers behind the front (the reader threads that work the sums out, here held busy on purpose) never
// delays a read of a sum: the front sends the copy it keeps from memory. A sum the front does not keep yet still waits for the reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'held-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a read of a kept sum is answered within 100 ms while every reader thread is held busy for 2 s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-held-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 5; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.' });
    const paths = ['/api/stats', '/api/runs?limit=200', '/api/questions?state=open&limit=1000', '/api/cells', '/api/next', '/api/lanes'];
    for (const path of paths) assert.equal((await call(fro, path)).status, 200, path); // each is kept now
    for (let i = 0; i < 5; i++) front.holdReader(i, 2000);
    await wait(50);
    for (const path of paths) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-read-by'], 'reader', path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a held reader`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
