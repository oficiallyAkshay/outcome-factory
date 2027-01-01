// A ticket the window never read and that is outside the first tickets kept warm answers within 100 ms while a board pass holds every reader thread,
// by no more than a reader or a held copy, never by the engine's main thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'cold-far-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('with 4 jobs and a board pass in progress, the first read of a ticket far down the list answers within 100 ms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cold-far-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (let i = 0; i < 80; i++) db.upsertTicket({ id: `F-${i}`, source: 't', title: 'work', job: 'build' });
    for (let i = 0; i < 4; i++) db.startRun({ id: `F-${i}#1`, ticket: `F-${i}`, job: 'build', lane: 'main' });
    assert.equal((await call(fro, '/api/tickets?limit=500&offset=0')).status, 200);
    await wait(3000); // the front keeps the tickets of the first page warm, a few at a time
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    const slow = [];
    for (const id of ['F-60', 'F-71', 'F-79']) {
      const a = await call(fro, `/api/tickets/${id}`);
      assert.equal(a.status, 200, id);
      assert.equal(JSON.parse(a.body).id, id);
      if (a.ms >= 100 || a.headers['x-read-by'] === 'engine') slow.push(`${id}: ${a.ms.toFixed(0)} ms by ${a.headers['x-read-by']}`);
    }
    assert.deepEqual(slow, []);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
