// A reader that is switched off answers no read: the engine answers each one in full, and the reader answers again once it is on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'list-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const ROUTES = ['/api/stats', '/api/runs', '/api/runs?limit=3&offset=1', '/api/questions?state=open', '/api/questions?state=all&limit=5', '/api/meters', '/api/cells', '/api/lanes', '/api/next', '/api/next?limit=2'];
const norm = b => { const j = JSON.parse(b); if (j && !Array.isArray(j)) delete j.at; return JSON.stringify(j); };

async function rig({ readerOn = () => true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-frl-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes, slots: 2 });
  const wrapped = createServer((req, res) => { api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const eng = { socketPath: socket };
  await call(eng, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readerOn, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { db, front, eng, fro: { port: front.address().port }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}


test('reads go to the engine while the reader is off and to the reader when it is on', async () => {
  let on = false;
  const r = await rig({ readerOn: () => on });
  try {
    for (const path of ['/api/stats', '/api/runs', '/api/meters', '/api/lanes']) {
      const a = await call(r.fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-read-by'], 'engine', `${path} is answered by the engine while the reader is off`);
    }
    on = true;
    const b = await call(r.fro, '/api/stats');
    assert.equal(b.headers['x-read-by'], 'reader');
  } finally { await r.stop(); }
});

test('with the reader on, tickets, a ticket, stats and questions are answered by the reader or a kept copy, never the engine', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'RT-1', source: 'trial', title: 'One', job: 'build' });
    const paths = ['/api/tickets?limit=50&offset=0', '/api/tickets/RT-1', '/api/stats', '/api/questions?state=open&limit=50'];
    for (const p of paths) await call(r.fro, p); // the first read of a route may be the engine's
    await wait(300);
    for (const p of paths) {
      const a = await call(r.fro, p);
      assert.equal(a.status, 200, p);
      assert.notEqual(a.headers['x-read-by'], 'engine', `${p} answered by ${a.headers['x-read-by']}`);
    }
  } finally { await r.stop(); }
});
