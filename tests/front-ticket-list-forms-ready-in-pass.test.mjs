// A board pass in progress (every reader thread held) delays the FIRST read of no form of the ticket list the window makes
// (a page of 1000, a count of 1, the whole list, the short closed list): the front keeps each from its start, as it keeps the page of 500.
// Was: only the page of 500 was kept from the start; each other form waited for a reader thread on its first read (3 to 11 s live, 2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'list-token';
const call = (opts, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ ...opts, path, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const FORMS = ['/api/tickets?limit=1000&offset=0', '/api/tickets?limit=1000', '/api/tickets?limit=1', '/api/tickets?all=1', '/api/tickets?closed=short&all=1', '/api/tickets?closed=short&limit=1000&offset=0'];

test('a pass in progress delays no first read of a ticket list form', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-forms-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (let i = 0; i < 5; i++) db.upsertTicket({ id: `L-${i}`, source: 't', title: 'work', job: 'build' });
    await wait(600); // the helper keeps each form
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    for (const path of FORMS) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a board pass`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
