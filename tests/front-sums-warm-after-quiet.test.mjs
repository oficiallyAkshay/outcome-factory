// With 4 or more jobs running, a window that wakes after a quiet time reads every route it makes within 100 ms: the sums are kept warm
// in the front with no read to ask for them, so none waits for the reader to work them out (every reader thread is held busy for 400 ms here, as a
// machine that the jobs have taken holds it: 420 to 726 ms live). Was: a sum was kept warm for 10 s after its last read only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'warm-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const PATHS = ['/api/stats', '/api/cells', '/api/next', '/api/lanes', '/api/runs?limit=200', '/api/questions?state=open&limit=1000', '/api/meters'];

test('every read of the window is answered within 100 ms after a quiet time, with 4 jobs running and every reader thread busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-warm-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 5; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 4; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    for (const path of PATHS) assert.equal((await call(fro, path)).status, 200, path); // the window has read each once
    // 11 s with no read, the jobs writing the whole time: more than the 10 s a sum was kept warm after its last read.
    let n = 0;
    const jobs = setInterval(() => db.noteAct('W-0#1', `step ${n++}`), 100);
    await wait(11_000);
    clearInterval(jobs);
    for (let i = 0; i < 5; i++) front.holdReader(i, 400);
    await wait(30);
    const reads = await Promise.all(PATHS.map(path => call(fro, path)));
    reads.forEach((a, i) => { assert.equal(a.status, 200, PATHS[i]); assert.ok(a.ms < 100, `${PATHS[i]} waited ${a.ms.toFixed(0)} ms after a quiet time`); });
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
