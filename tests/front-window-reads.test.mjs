// The reads the window makes besides the three lists (lanes, next, stats, throughput, meters, cells) are answered by
// the front process from the last ready answer, not by the engine: at 4 or more jobs they were the slow ones (cells 2.4 s, meters 1 s).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'window-reads-token', auth = { authorization: `Bearer ${TOKEN}` };
const call = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(body);
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-wr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 2 });
  const wrapped = createServer((req, res) => { api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  return { db, front, port: front.address().port, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

const ROUTES = ['/api/lanes', '/api/next', '/api/stats', '/api/throughput', '/api/meters', '/api/cells'];

test('each read of the window besides the lists is answered by the front once it is kept, ', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'W-1', source: 't', title: 'one' });
    for (const p of ROUTES) assert.equal((await call(r.port, p, { headers: auth })).status, 200, `${p} first read (the engine's)`);
    await wait(300); // the helper has asked the engine for each kept read once more
    for (const p of ROUTES) {
      const a = await call(r.port, p, { headers: auth });
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-answered-by'], 'front', `${p} is answered by the front`);
    }
  } finally { await r.stop(); }
});

test('a ticket read is answered by the front once kept, and never older than the last save', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'W-2', source: 't', title: 'two' });
    const path = '/api/tickets/W-2';
    assert.equal((await call(r.port, path, { headers: auth })).status, 200, 'first read (the engine\'s)');
    await wait(300);
    const kept = await call(r.port, path, { headers: auth });
    assert.equal(kept.headers['x-answered-by'], 'front', 'the second read is the front\'s');
    assert.equal(JSON.parse(kept.body).id, 'W-2');
    // A save, then a read at once: the answer holds the save, from the engine or from a kept answer made after it.
    const put = await call(r.port, '/api/tickets/W-2/line', { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ line: 'x' }) });
    const after = await call(r.port, path, { headers: auth });
    assert.equal(after.status, 200);
    if (put.status === 200) assert.ok(Number(after.headers['x-change']) >= Number(put.headers['x-change'] ?? 0), 'a read after a save is not older than it');
    assert.equal((await call(r.port, '/api/tickets/NOPE', { headers: auth })).status, 404);
  } finally { await r.stop(); }
});

test('the first read of each list the window opens with is already ready data', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'W-3', source: 't', title: 'three' });
    for (let i = 0; i < 100 && r.front.readersUp() < 4; i++) await wait(50);
    await wait(600);
    for (const p of ['/api/lanes', '/api/next', '/api/stats', '/api/runs?limit=200', '/api/questions?state=open&limit=1000', '/api/tickets?limit=500&offset=0']) {
      const a = await call(r.port, p, { headers: auth });
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-answered-by'], 'front', `${p} first read is the front's`);
    }
  } finally { await r.stop(); }
});
