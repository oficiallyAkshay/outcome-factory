// GET /api/config is the reader's: it is answered while the engine says nothing (frozen) and while it is away (restarting), from the
// settings the engine kept in its record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'cfg-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('GET /api/config is answered by the reader while the engine is frozen and while it is away', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cfg-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ paused: false, cards: { reviews: true } }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, configFile });
  let silent = false, wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const direct = await call({ socketPath: socket }, '/api/config'); // the engine's own answer keeps the settings in its record
  assert.equal(direct.status, 200);
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const fro = { port: front.address().port };
    silent = true; // frozen: it takes the call and says nothing
    const frozen = await call(fro, '/api/config');
    assert.equal(frozen.status, 200);
    assert.equal(frozen.headers['x-read-by'], 'reader');
    assert.equal(JSON.parse(frozen.body).cards.reviews, true);
    await new Promise(ok => wrapped.close(ok)); // away: its socket takes no call
    const away = await call(fro, '/api/config');
    assert.equal(away.status, 200);
    assert.equal(away.headers['x-read-by'], 'reader');
    assert.deepEqual(JSON.parse(away.body).pauses, []);
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
