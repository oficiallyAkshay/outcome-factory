// The first read of a ticket list query the front does not keep yet (a state, another page size) waited for the engine, and so for its board work.
// The reader thread answers it from the database, and the front keeps it from then on, so the next read is ready bytes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'new-list-token';
const call = (port, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a ticket list query that is not kept yet is answered by the reader while the engine is held, then kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-newlist-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 2 });
  let hold = false;
  const wrapped = createServer((req, res) => { if (hold && req.url.startsWith('/api/tickets')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `N-${i}`, source: 't', title: `t${i}` });
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    await wait(500);
    const full = JSON.parse((await call(front.address().port, '/api/tickets?limit=500&offset=0')).body);
    hold = true;
    const other = '/api/tickets?limit=9&offset=2';
    const a = await call(front.address().port, other);
    assert.equal(a.status, 200);
    assert.equal(a.headers['x-read-by'], 'reader', 'the reader thread answers a list query the front has not kept');
    assert.deepEqual(JSON.parse(a.body).map(t => t.id), full.slice(2, 11).map(t => t.id), 'the rows equal the full list');
    const b = await call(front.address().port, other);
    assert.equal(b.headers['x-read-by'], 'kept', 'the next read of it is ready bytes');
    assert.equal(b.body, a.body);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
