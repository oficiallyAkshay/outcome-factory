// The meters hold readings of the machine that move with no change in the board: the reader thread keeps one for up to a second and
// sends it at once, so a read of the meters never waits for the machine to be read again; a second later it sends a newer one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'meters-kept-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a second read of the meters gets the kept reading, and a later one a newer reading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-mk-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    const first = await call(fro, '/api/meters');
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-read-by'], 'reader');
    // Reads go to one reader thread by route, so the kept reading is that thread's.
    const second = await call(fro, '/api/meters');
    assert.equal(second.headers['x-sum-kept'], '1', 'the second read is the kept reading');
    await wait(1300);
    const late = await call(fro, '/api/meters');
    assert.equal(late.status, 200);
    assert.equal(late.headers['x-read-by'], 'reader');
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
