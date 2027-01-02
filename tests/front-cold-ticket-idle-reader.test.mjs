// A slow board pass in progress (every reader thread held busy for 1.5 s here, as a board build at 4 or more jobs holds one) delays none of the nine
// reads of the window: each is answered from what the front holds, also right after a save of the window and for a ticket the window read before.
// Was: the why of a ticket was never held and waited for a reader thread (0 of 2 within 100 ms live, 2026-12-31); a sum behind the front's newest save, and every read of a ticket, waited for a reader thread (stats median 2.2 s live).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'pass-token';
const call = (opts, path, method = 'GET', body = null) => new Promise((ok, no) => {
  const at = performance.now();
  const data = body && Buffer.from(JSON.stringify(body));
  const req = request({ ...opts, path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, ...(data && { 'content-type': 'application/json', 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end(data);
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a cold ticket read goes to an idle reader thread when another ticket read waits on the first one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-idle-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (let i = 0; i < 3; i++) db.upsertTicket({ id: `C-${i}`, source: 't', title: 'work', job: 'build' });
    front.holdReader(0, 1500);
    await wait(30);
    const first = call(fro, '/api/tickets/C-0'); // waits on the held thread
    for (let i = 0; i < 200 && !front.readerBusy(0); i++) await wait(10); // the first read is in flight on it, as a loaded runner may take longer than a fixed wait
    const second = await call(fro, '/api/tickets/C-1');
    assert.equal(second.status, 200);
    assert.ok(second.ms < 100, `a cold ticket read waited ${second.ms.toFixed(0)} ms behind another`);
    assert.equal((await first).status, 200);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
