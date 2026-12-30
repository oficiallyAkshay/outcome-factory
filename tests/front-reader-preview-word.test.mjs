// With 4 or more jobs and the reader on, a read of one ticket, the questions, cells, meters, stats and runs is answered by the reader,
// never passed to the engine: a body that holds the word "preview" (a question that asked for a preview, a run step named so) is no reason to pass it on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'word-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('with 4 jobs running and the reader on, reads whose body names a preview are answered by the reader, not the engine', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-frp-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 4; i++) {
      db.upsertTicket({ id: `J-${i}`, source: 't', title: `job ${i}`, job: 'build' });
      db.startRun({ id: `J-${i}#1`, ticket: `J-${i}`, job: 'build', lane: 'main', ttl: 60_000, owner: 'job' });
      db.setStep(`J-${i}#1`, 'preview', 'running');
    }
    db.addEntry({ ticket: 'J-0', kind: 'question', round: 1, key: 'q1', body: { text: 'Take it?', preview: { commit: 'abc1234' } } });
    for (let i = 0; i < 100 && front.readersUp() < 6; i++) await wait(50);
    const fro = { port: front.address().port };
    silent = true;
    for (const path of ['/api/tickets/J-0', '/api/questions?state=open', '/api/cells', '/api/meters', '/api/stats', '/api/runs']) {
      const t = Date.now(), a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-answered-by'], 'front', path);
      assert.ok(Date.now() - t < 500, `${path} took ${Date.now() - t} ms`);
    }
    const q = await call(fro, '/api/questions?state=open');
    assert.ok(q.body.includes('"preview"'), 'the fixture holds the word');
    assert.equal(q.headers['x-read-by'], 'reader');
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
