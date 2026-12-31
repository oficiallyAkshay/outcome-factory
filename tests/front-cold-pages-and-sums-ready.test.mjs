// After a front restart the window found its first read of each later page of the ticket list passed to the engine, and the first pass of the cells and
// the meters thrown away (the reader was asked for them twice, and the window waited behind both). Every full page is now kept from the start, and the
// first pass of each kept sum is the copy the window reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'cold-pages-token', auth = { authorization: `Bearer ${TOKEN}` };
const call = (port, path) => new Promise((ok, no) => {
  const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: auth }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('every full page of the ticket list, and the cells and the meters, are ready before the first read after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cold-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 2 });
  const asked = [];
  const wrapped = createServer((req, res) => { asked.push(req.url); api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  for (let i = 0; i < 1100; i++) db.upsertTicket({ id: `C-${i}`, source: 't', title: `t${i}` });
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    await wait(1500);
    for (const p of ['/api/tickets?limit=500&offset=0', '/api/tickets?limit=500&offset=500', '/api/tickets?limit=500&offset=1000', '/api/cells', '/api/meters']) {
      const a = await call(front.address().port, p);
      assert.equal(a.status, 200, p);
      assert.equal(a.headers['x-answered-by'], 'front', `${p} is answered from the front's memory on its first read`);
    }
    const last = JSON.parse((await call(front.address().port, '/api/tickets?limit=500&offset=1000')).body);
    assert.equal(last.length, 100, 'the last page holds the rest');
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
