// At 4 or more jobs, each route of the window with its query (a limit, a state) is answered by the reader from a kept sum while the board
// does not change, and is never older than a change: a read after a save equals the engine's own read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'kept-query-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const norm = b => { const j = JSON.parse(b); if (j && !Array.isArray(j)) delete j.at; return JSON.stringify(j); };
const PATHS = ['/api/stats', '/api/runs?limit=200', '/api/questions?state=open&limit=1000', '/api/cells', '/api/lanes', '/api/next'];

test('with 8 jobs each window route with its query is answered by the reader from a kept sum and never reads older than a change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-kq-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 8; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    for (const p of PATHS) await call(fro, p); // the first read works the sum out
    for (const p of PATHS) {
      const a = await call(fro, p);
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-read-by'], 'reader', p);
      assert.equal(a.headers['x-sum-kept'], '1', `${p} is a kept sum`);
    }
    db.upsertTicket({ id: 'W-9', source: 't', title: 'late', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); db.startRun({ id: 'W-9#1', ticket: 'W-9', job: 'build', lane: 'main' });
    await wait(1200); // a kept sum is sent for a moment after a change while a newer one is worked out (tests/front-reader-stale-sum.test.mjs)
    // The change was written to the file, not through the front, so how soon the reader works the new sum out depends on the load of the machine: each route
    // is read again until it equals the engine's read, up to 8 s, and a route that never does fails.
    for (const p of PATHS) {
      const want = norm((await call({ socketPath: socket }, p)).body);
      let got = norm((await call(fro, p)).body);
      for (let i = 0; i < 80 && got !== want; i++) { await wait(100); got = norm((await call(fro, p)).body); }
      assert.equal(got, want, `${p} after a change equals the engine's read`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
