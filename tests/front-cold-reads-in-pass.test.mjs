// A board pass in progress (every reader thread held) delays the FIRST read of a ticket the window never read, of each list form, of cells and of meters.
// Was: a ticket never read before, and a list form the front did not keep, waited for a reader thread (3.6 s and 15 s live at 4 or more jobs, 2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'cold-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const PATHS = ['/api/tickets/C-3', '/api/tickets?limit=500&offset=0', '/api/tickets?limit=1', '/api/tickets?closed=short&limit=1000&offset=0', '/api/cells', '/api/meters'];

test('a pass in progress delays no first read of one ticket, a list form, cells or meters', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cold-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  // The tickets are on the board before the front starts, so its first list read holds them: made after, they reached the first tickets only after the next list refresh, and a read 1.5 s on could still be the first.
  for (let i = 0; i < 6; i++) db.upsertTicket({ id: `C-${i}`, source: 't', title: 'work', job: 'build' });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    await wait(1500); // the front keeps what it keeps from its start
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    for (const path of PATHS) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a board pass`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
