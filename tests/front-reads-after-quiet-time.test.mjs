// A read that comes after a quiet time, with every reader thread held by a board pass, is answered at once from the copy the front holds (up to 60 s old, 15 s for the meters),
// marked stale, and a newer one is asked: none of the ten reads waits for a reader thread.
// Was: a copy older than 10 s (5 s for the meters, 6 s for a ticket) waited for the reader (cells and meters 0.8 to 2.1 s live at 4 or more jobs, 2026-12-31).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'pass-token';
const call = (opts, path, method = 'GET', body = null) => new Promise((ok, no) => {
  const at = performance.now();
  const data = body && Buffer.from(JSON.stringify(body));
  const req = request({ ...opts, path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, ...(data && { 'content-type': 'application/json', 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end(data);
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const PATHS = ['/api/tickets/W-1/why', '/api/stats', '/api/cells', '/api/lanes', '/api/next', '/api/tickets/W-1', '/api/meters', '/api/questions?state=open&limit=1000', '/api/runs?limit=200', '/api/tickets?limit=500&offset=0'];

test('a read after a quiet time is answered from the held copy while every reader is held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-quiet-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    db.upsertTicket({ id: 'W-1', source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 });
    for (const path of PATHS) assert.equal((await call(fro, path)).status, 200, path);
    await wait(700); // the warm asks end
    const real = Date.now();
    mock.timers.enable({ apis: ['Date'], now: real });
    for (let i = 0; i < 4; i++) front.holdReader(i, 2500);
    await wait(30);
    mock.timers.tick(12_000); // the copies are 12 s old
    for (const path of PATHS) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms after a quiet time`);
    }
  } finally {
    mock.timers.reset();
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
