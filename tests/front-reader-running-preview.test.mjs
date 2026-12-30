// A read of a ticket whose question holds a running preview is answered by the reader thread at once, with the preview's state from the engine's
// record, while the engine is busy with a pass and answers nothing: the read never waits for the pass. The engine still hears of the read (it counts as use
// of the preview), by a call the front makes with no wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { writeFacts } from '../src/engine-facts.mjs';

const TOKEN = 'run-preview-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a ticket with a running preview is answered by the reader during a pass, and the engine is told of the read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-frr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const heard = [];
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) { heard.push(req.url); return; } api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    db.upsertTicket({ id: 'P-0', source: 't', title: 'site', job: 'build' });
    db.addEntry({ ticket: 'P-0', kind: 'question', round: 1, key: 'q1', body: { text: 'Take it?', preview: { commit: 'abc1234' } } });
    for (let i = 0; i < 100 && front.readersUp() < 5; i++) await wait(50);
    const fro = { port: front.address().port };
    silent = true; // a pass: the engine answers nothing, and writes nothing over its record
    writeFacts(db, { previews: { 'P-0:1': { state: 'running', port: 4000 } } });
    const t = Date.now(), a = await call(fro, '/api/tickets/P-0');
    assert.equal(a.status, 200);
    assert.equal(a.headers['x-read-by'], 'reader', 'a read of a ticket with a running preview waited for the engine');
    assert.match(a.body, /"state":"running"/, 'the answer holds the preview state of the engine\'s record');
    assert.ok(Date.now() - t < 300, `the read took ${Date.now() - t} ms`);
    await wait(200);
    assert.ok(heard.includes('/api/tickets/P-0'), 'the engine was not told of the read, so the preview would stop as unused');
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
