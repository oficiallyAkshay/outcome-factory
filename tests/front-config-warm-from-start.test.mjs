// The first read of the settings, from a window that never read them, is within 100 ms with the engine silent and every reader thread held.
// Was: the settings were cold until a window read them, so that read waited on the reader or the engine (1.4 to 3 s live at 8 to 9 jobs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'config-warm-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('the first read of the settings is within 100 ms while the engine is silent and the readers are held', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cw-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ paused: false }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, configFile });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    await wait(1500); // no window has read the settings yet
    silent = true;
    for (let i = 0; i < 4; i++) front.holdReader(i, 2500);
    await wait(30);
    const a = await call(fro, '/api/config');
    assert.equal(a.status, 200);
    assert.ok(a.ms < 100, `the settings waited ${a.ms.toFixed(0)} ms`);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
