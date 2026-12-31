// A ticket list with a query the front does not keep (a page size or an offset the window asks for first) is answered by the reader
// thread, never by the engine thread, which a board pass can hold for seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'unkept-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('an unkept ticket list query is answered by the reader while the engine does not answer', async () => {
  let silent = false;
  const dir = mkdtempSync(join(tmpdir(), 'of-fut-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2 });
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    for (let i = 0; i < 3; i++) db.upsertTicket({ id: `T-${i}`, source: 't', title: `t${i}`, job: 'build' });
    const fro = { port: front.address().port };
    const want = JSON.parse((await call({ socketPath: socket }, '/api/tickets?limit=7&offset=0')).body).map(t => t.id);
    silent = true;
    const t = Date.now(), a = await call(fro, '/api/tickets?limit=7&offset=0');
    assert.equal(a.status, 200);
    assert.equal(a.headers['x-read-by'], 'reader');
    assert.ok(Date.now() - t < 300, `took ${Date.now() - t} ms`);
    assert.deepEqual(JSON.parse(a.body).map(x => x.id), want);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
