// The reads the window makes besides the three lists (lanes, next, stats, throughput, meters, cells, config) are answered by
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
  let engineReads = 0;
  const wrapped = createServer((req, res) => { if (req.method === 'GET') engineReads++; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  return { db, port: front.address().port, engineReads: () => engineReads, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

const ROUTES = ['/api/lanes', '/api/next', '/api/stats', '/api/throughput', '/api/meters', '/api/cells'];

test('each read of the window besides the lists is answered by the front once it is kept, and the engine is not asked again', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'W-1', source: 't', title: 'one' });
    for (const p of ROUTES) assert.equal((await call(r.port, p, { headers: auth })).status, 200, `${p} first read (the engine's)`);
    await wait(300); // the helper has asked the engine for each kept read once more
    const before = r.engineReads();
    for (const p of ROUTES) {
      const a = await call(r.port, p, { headers: auth });
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-answered-by'], 'front', `${p} is answered by the front`);
    }
    assert.equal(r.engineReads(), before, 'no kept read reached the engine');
  } finally { await r.stop(); }
});
