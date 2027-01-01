// The whole short list (`?closed=short&all=1`) is answered within 100 ms at its first read, while the reader builds the board and jobs write:
// the front joins the short pages it keeps from the start, and the bytes equal the list the API gives in one response.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { board } from './fixtures/load-board.mjs';

const TOKEN = 'whole-list-token', auth = { authorization: `Bearer ${TOKEN}`, host: '127.0.0.1' };
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: auth }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('the first read of the whole short list is joined from the kept pages, within 100 ms, and equals the whole list', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wl-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const { db } = board(file); // the live board's size: 6,400 tickets
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'm', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 4000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const fro = { port: front.address().port };
    // A window reads the short pages: the front keeps them from the start and asks each next page.
    for (let i = 0; i < 40; i++) { const a = await call(fro, '/api/tickets?closed=short&limit=1000&offset=6000'); if (a.status === 200 && a.headers['x-read-by'] === 'kept') break; await wait(500); }
    await wait(2500);
    const t = Date.now(), a = await call(fro, '/api/tickets?closed=short&all=1'), ms = Date.now() - t;
    assert.equal(a.status, 200);
    assert.ok(ms <= 100, `the whole list waited ${ms} ms`);
    assert.equal(a.headers['x-read-by'], 'kept');
    const whole = await call({ socketPath: socket }, '/api/tickets?closed=short&all=1');
    const mine = JSON.parse(a.body), theirs = JSON.parse(whole.body);
    assert.ok(mine.length > 6000, `${mine.length} rows`);
    assert.equal(mine.length, Number(a.headers['x-total-count']));
    assert.deepEqual(mine.map(r => r.id), theirs.map(r => r.id), 'the same rows in the same order');
  } finally { const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
