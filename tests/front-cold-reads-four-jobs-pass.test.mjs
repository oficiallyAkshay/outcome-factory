// With 4 jobs running and a board pass in progress (every reader thread held busy, as a board build holds them at 4 or more jobs), a read the window
// never made before (another ticket, another page size or state) is answered within 100 ms too, by no more than the reader or a held copy, never by the engine's main thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'cold-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const WARM = ['/api/stats', '/api/lanes', '/api/next', '/api/questions?state=open&limit=1000', '/api/runs?limit=200', '/api/tickets/W-0'];
const COLD = ['/api/stats', '/api/lanes', '/api/next', '/api/questions?state=open&limit=50', '/api/questions?state=open', '/api/runs?limit=50', '/api/runs', '/api/tickets/W-3', '/api/tickets/W-5', '/api/tickets/G-1'];

test('with 4 jobs and a board pass in progress, lanes, next, runs, stats, questions and one ticket answer within 100 ms, also the first time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cold-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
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
    for (let i = 0; i < 6; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); if (i < 4) db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    for (const path of WARM) assert.equal((await call(fro, path)).status, 200, path);
    await wait(600); // the front keeps the first tickets of the list warm
    db.noteAct('W-0#1', 'a step');
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    const slow = [], first = {};
    for (const path of COLD) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      first[path] = a.body;
      if (a.ms >= 100 || a.headers['x-read-by'] === 'engine') slow.push(`${path}: ${a.ms.toFixed(0)} ms by ${a.headers['x-read-by']}`);
    }
    assert.deepEqual(slow, []);
    await wait(1700); // the pass is over: a page cut from a longer held page holds the same rows as a full read
    const ids = b => JSON.parse(b).map(r => r.id ?? `${r.ticket}#${r.round}`); // a held copy may be a change behind (marked stale), never another set of rows
    for (const path of COLD.filter(x => /questions|runs/.test(x))) assert.deepEqual(ids(first[path]), ids((await call(fro, path)).body), path);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
