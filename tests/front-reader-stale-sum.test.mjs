// With 8 jobs saving, a read right after a change gets the kept sum at once, marked stale, never one older than the front's newest save;
// a moment later it equals the engine's read. (Was: each read waited for a whole new sum, about 2 s live, and fell back to the engine.)
// Old header: At 4 or more jobs, each route of the window with its query (a limit, a state) is answered by the reader from a kept sum while the board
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

test('a read right after a change gets the kept sum at once, and a moment later the new one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ss-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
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
    for (const p of PATHS) await call(fro, p);
    for (const p of PATHS) await call(fro, p);
    db.upsertTicket({ id: 'S-1', source: 't', title: 'late', job: 'build' });
    for (const p of PATHS) {
      const a = await call(fro, p);
      assert.equal(a.headers['x-read-by'], 'reader', p);
      assert.equal(a.headers['x-sum-stale'], '1', `${p} is a kept sum sent while a newer one is worked out`);
    }
    // The front and the reader thread each keep a sum for up to a second, so the new one is there within two; the rest is room for a loaded machine.
    const end = Date.now() + 3000, late = async p => norm((await call(fro, p)).body) !== norm((await call({ socketPath: socket }, p)).body);
    for (const p of PATHS) { while (await late(p) && Date.now() < end) await wait(50); assert.equal(await late(p), false, `${p} is the engine's own answer a moment later`); }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
