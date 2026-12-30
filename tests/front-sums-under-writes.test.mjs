// A board that jobs write to all the time moves its change counter faster than a sum (stats, cells) is worked out. The reader thread then
// gives the newest sum it holds when that is young, instead of making each read wait for a sum newer than the counter (2 to 7 s live at
// 4 or more jobs). The answer says its own change number, and every read is answered by the reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { board } from './fixtures/load-board.mjs';

const TOKEN = 'sum-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, ms: 0, body: Buffer.concat(p) })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('stats and cells are answered by the reader within 100 ms while 8 jobs write all the time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-fsw-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const { db: seeded } = board(file); seeded.close();
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  let writing = true, n = 0;
  const writer = (async () => { while (writing) { db.addEntry({ ticket: 'K-1-1', kind: 'note', body: { text: `Note ${n++}.` } }); await wait(3); } })();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 5; i++) await wait(50);
    const fro = { port: front.address().port };
    for (const p of ['/api/stats', '/api/cells']) await call(fro, p); // the first read of each is the warm one
    await wait(1500);
    const waits = { '/api/stats': [], '/api/cells': [] };
    for (let i = 0; i < 40; i++) for (const p of Object.keys(waits)) {
      const t = performance.now(), a = await call(fro, p);
      waits[p].push(performance.now() - t);
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-read-by'], 'reader', p);
      assert.ok(a.headers['x-change'], 'the answer names its change number');
      await wait(20);
    }
    for (const [p, w] of Object.entries(waits)) { w.sort((x, y) => x - y); assert.ok(w.at(-3) <= 100, `${p}: 38 of 40 reads must wait at most 100 ms; the third slowest waited ${w.at(-3).toFixed(0)} ms`); }
  } finally {
    writing = false; await writer;
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
