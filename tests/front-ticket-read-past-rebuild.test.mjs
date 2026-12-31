// A thread that builds the memo of the board on its clock holds a read of one ticket for the whole build (seconds at 6,400 tickets, live 2026-12-31),
// and a list form read once made room by dropping a page the front kept from the start. Neither delays a read now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'rebuild-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a read of a ticket and of a first list form waits for no thread that builds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rebuild-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (let i = 0; i < 60; i++) db.upsertTicket({ id: `R-${i}`, source: 't', title: 'work', job: 'build' });
    await wait(600);
    // 30 forms of the list that the front does not keep from the start: each is kept once read, and the seeds stay.
    for (let i = 2; i < 32; i++) assert.equal((await call(fro, `/api/tickets?limit=${i}&offset=0`)).status, 200);
    front.holdReader(0, 1500, true);
    await wait(30);
    const a = await call(fro, '/api/tickets/R-59');
    assert.equal(a.status, 200);
    assert.ok(a.ms < 700, `a ticket read waited ${a.ms.toFixed(0)} ms behind a build`);
    for (let i = 1; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    const b = await call(fro, '/api/tickets?limit=1');
    assert.ok(b.ms < 100, `a kept first form waited ${b.ms.toFixed(0)} ms`);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
