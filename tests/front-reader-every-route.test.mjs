// Every read route of the window that answers from the database is answered by the reader thread, never the engine: this test fails when the engine is
// silent and a route is not the reader's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'all-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-fa-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { db, front, fro: { port: front.address().port }, silence: v => { silent = v; }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('with 8 running jobs and a silent engine, each read route that answers from the database is the reader\'s', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 8; i++) { r.db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); r.db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    r.silence(true);
    const paths = ['/api/tickets?limit=500&offset=0', '/api/tickets?limit=1', '/api/tickets?closed=short&limit=1000&offset=0', '/api/tickets/W-0', '/api/tickets/W-3/why', '/api/lessons', '/api/metrics?ticket=W-0', '/api/not-now', '/api/runs/W-0%231', '/api/questions?state=open&limit=1000', '/api/cells', '/api/meters', '/api/stats', '/api/runs?limit=200', '/api/next', '/api/lanes'];
    const slow = [];
    for (const path of paths) { const a = await call(r.fro, path); const by = a.headers['x-read-by']; if (by !== 'reader' && !(by === 'kept' && path.startsWith('/api/tickets?'))) slow.push(`${path} ${a.status} ${a.headers['x-answered-by'] ?? 'none'}`); }
    assert.deepEqual(slow, [], 'a read route not answered by the reader');
  } finally { await r.stop(); }
});
