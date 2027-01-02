// A fast read the reader answers, and a read that fails, each land in window-times with the process that answered in `by`, while the engine is held busy by a pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { load } from '../src/window-times.mjs';

const TOKEN = 'rp-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok(res.statusCode)); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('reads the reader answers while a pass holds the engine are reported with by: reader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rp-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), times = join(dir, 'window-times.jsonl');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, windowTimes: times });
  let busy = false;
  const wrapped = createServer((req, res) => { if (busy && req.url.startsWith('/api/') && req.url !== '/api/version' && req.url !== '/api/window-times') return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  try {
    const port = front.address().port;
    busy = true;
    for (const path of ['/api/cells', '/api/meters', '/api/next', '/api/lanes', '/api/stats']) assert.equal(await call({ port }, path), 200, path);
    let rows = [];
    for (let i = 0; i < 60 && !rows.some(r => r.what === 'GET stats'); i++) { await wait(100); rows = load(times); }
    for (const w of ['GET cells', 'GET meters', 'GET next', 'GET lanes', 'GET stats']) {
      const r = rows.find(x => x.what === w);
      assert.ok(r, `${w} is reported`); assert.equal(r.by, 'reader', w);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
