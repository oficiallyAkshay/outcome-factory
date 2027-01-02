// Every read the front answers names the process that did: the reader thread, the front's kept copy or the engine. A row of window-times
// keeps that name (`by`). The reads are sent while the engine is busy with a pass (it holds every answer), and the reader must answer them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { record } from '../src/window-times.mjs';

const TOKEN = 'by-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('reads sent while a pass holds the engine are answered by the reader, and each answer names its process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-by-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let busy = false;
  const wrapped = createServer((req, res) => { if (busy && req.url.startsWith('/api/') && req.url !== '/api/version') return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  try {
    db.upsertTicket({ id: 'W-1', source: 't', title: 'work', job: 'build' });
    const port = front.address().port;
    const before = await call({ socketPath: socket }, '/api/lanes');
    assert.equal(before.headers['x-read-by'], undefined, 'the engine itself names nobody');
    // The front keeps the list some moments after it starts: a read before that is the reader's, so a fast machine never saw the kept copy.
    for (let i = 0; i < 100 && (await call({ port }, '/api/tickets?limit=500&offset=0')).headers['x-read-by'] !== 'kept'; i++) await wait(20);
    busy = true;
    for (const path of ['/api/tickets/W-1', '/api/cells', '/api/meters', '/api/questions?state=open&limit=10', '/api/next', '/api/lanes', '/api/runs?limit=10', '/api/stats']) {
      const a = await call({ port }, path);
      assert.equal(a.status, 200, path); assert.equal(a.headers['x-read-by'], 'reader', path);
    }
    const kept = await call({ port }, '/api/tickets?limit=500&offset=0');
    assert.equal(kept.headers['x-read-by'], 'kept');
    busy = false;
    assert.equal((await call({ port }, '/api/alive')).headers['x-read-by'], 'engine');
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a window-times row keeps by, and refuses a name that is no process', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'wt-by-')), 'w.jsonl');
  const r = record(f, [{ at: 1, kind: 'read', ms: 5, ok: true, what: 'GET cells', by: 'reader' }, { at: 2, kind: 'read', ms: 5, ok: true, what: 'GET cells', by: 'me' }]);
  assert.equal(r.saved, 1); assert.equal(r.leftOut, 1);
  assert.equal(JSON.parse(readFileSync(f, 'utf8').trim()).by, 'reader');
});
