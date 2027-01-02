// A read the reader refuses for the request itself (a 400 with no ticket named, a 404 for a run or a stream that is not there) is the reader's answer:
// the engine would say the same from the same database, so the front never asks its busy thread again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'refusal-token';
const call = (port, path) => new Promise((ok, no) => {
  const req = request({ port, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, headers: res.headers })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a 400 or 404 of the reader is sent as the reader\'s, while the engine is held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-refuse-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let busy = false;
  const wrapped = createServer((req, res) => { if (busy && req.url.startsWith('/api/') && req.url !== '/api/version') return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  try {
    const port = front.address().port;
    busy = true;
    const started = Date.now();
    for (const [path, status] of [['/api/metrics', 400], ['/api/runs/NOPE-1%231', 404], ['/api/streams/NONE/layout', 404]]) {
      const a = await call(port, path);
      assert.equal(a.status, status, path);
      if (path !== '/api/streams/NONE/layout') assert.equal(a.headers['x-read-by'], 'reader', path);
    }
    assert.ok(Date.now() - started < 700, 'no read waited for the held engine');
  } finally {
    busy = false;
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
