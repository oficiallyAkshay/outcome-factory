// A layout save sent by the window (a browser page of this machine: it sends an Origin header on every save) made while a pass holds the engine's thread is confirmed within 1 s, by a reader thread of the front process, and lands in the database.
// Was: the save went to the engine's thread and waited behind the pass (1004 ms failed, 1002 ms and 1327 ms live at 7 jobs, 2027-01-01).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'layout-token';
const wait = ms => new Promise(r => setTimeout(r, ms));
const call = (port, method, path, body) => new Promise((ok, no) => {
  const at = performance.now(), data = body ? Buffer.from(JSON.stringify(body)) : null;
  const req = request({ port, host: '127.0.0.1', path, method, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, ...(data && { 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(data);
});

test('a layout save with an Origin header in the middle of a pass is confirmed within 1 s and lands', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-layout-pass-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let held = false; const timers = []; // a pass holds the engine's thread: it answers nothing for 3 s
  const engine = createServer((req, res) => { if (held) timers.push(setTimeout(() => api.emit('request', req, res), 3000)); else api.emit('request', req, res); });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const port = front.address().port;
  try {
    await wait(500);
    held = true;
    const a = await call(port, 'PUT', '/api/streams/main/layout/cards/C-1', { x: 10, y: 20, w: 200, h: 80 });
    assert.equal(a.status, 200, a.body);
    assert.ok(a.ms < 1000, `the save took ${a.ms.toFixed(0)} ms`);
    assert.equal(a.headers['x-saved-by'], 'reader');
    assert.deepEqual(db.layout('main').cards['C-1'], { x: 10, y: 20, w: 200, h: 80 });
    const bad = await call(port, 'PUT', '/api/streams/main/layout/notes/C-1', { text: 'x'.repeat(200), w: 100, h: 50 });
    assert.equal(bad.status, 409);
    assert.ok(bad.ms < 1000, `the refusal took ${bad.ms.toFixed(0)} ms`);
    const gone = await call(port, 'DELETE', '/api/streams/main/layout/cards/C-1');
    assert.equal(gone.status, 200);
    assert.ok(gone.ms < 1000, `the delete took ${gone.ms.toFixed(0)} ms`);
    assert.equal(db.layout('main').cards['C-1'], undefined);
  } finally {
    timers.forEach(clearTimeout);
    const closed = new Promise(ok => front.close(ok)); engine.close(); api.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
