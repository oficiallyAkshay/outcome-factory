// A page of the ticket list the window read more than LIST_HOLD_MS (3 s) ago is still answered from the copy the front holds while a newer one is asked of the reader,
// never from a wait for the reader that builds the whole list (1.1 to 4.1 s live at 4 or more jobs, 2026-12-31).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'older-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a list page read 4 s ago is sent from the held copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-older-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const fro = { port: front.address().port };
    db.upsertTicket({ id: 'L-1', source: 't', title: 'one', job: 'build' });
    // More forms than the front keeps ready (24): the first one is held only as a read copy.
    for (let i = 1; i <= 30; i++) assert.equal((await call(fro, `/api/tickets?limit=${30 + i}&offset=0`)).status, 200);
    const path = '/api/tickets?limit=31&offset=0';
    await wait(4000);
    const again = await call(fro, path);
    assert.equal(again.status, 200);
    assert.equal(again.headers['x-answered-by'], 'front');
    assert.equal(again.headers['x-sum-stale'], '1');
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
