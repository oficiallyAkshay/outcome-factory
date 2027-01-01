// A ticket-answer save made while a pass holds the engine's thread is confirmed within 1 s, by a reader thread of the front process, and lands in the database.
// Was: the save went to the engine's thread and waited behind the pass (7,336 ms live at 7 jobs, 2027-01-01).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'answer-token';
const wait = ms => new Promise(r => setTimeout(r, ms));
const call = (port, method, path, body) => new Promise((ok, no) => {
  const at = performance.now(), data = body ? Buffer.from(JSON.stringify(body)) : null;
  const req = request({ port, host: '127.0.0.1', path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, ...(data && { 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(data);
});

test('a ticket-answer save in the middle of a pass is confirmed within 1 s and lands', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-answer-pass-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  db.upsertTicket({ id: 'K-1', source: 'test', title: 'one', job: 'build', intent: 'open' });
  db.addEntry({ ticket: 'K-1', kind: 'question', round: 1, key: 'q:1', body: { text: 'Which?', choices: [{ label: 'a', description: 'First.' }, { label: 'b', description: 'Second.' }] } });
  let held = false; const timers = []; // a pass holds the engine's thread: it answers nothing for 3 s
  const engine = createServer((req, res) => { if (held) timers.push(setTimeout(() => api.emit('request', req, res), 3000)); else api.emit('request', req, res); });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const port = front.address().port;
  try {
    await wait(500);
    held = true;
    const a = await call(port, 'POST', '/api/tickets/K-1/answer', { round: 1, choice: 'a' });
    assert.equal(a.status, 201, a.body);
    assert.ok(a.ms < 1000, `the save took ${a.ms.toFixed(0)} ms`);
    assert.equal(a.headers['x-saved-by'], 'reader');
    assert.equal(db.entries('K-1', 'answer').length + (db.event('ui:answer:K-1:1') ? 1 : 0) > 0, true);
    const again = await call(port, 'POST', '/api/tickets/K-1/answer', { round: 1, choice: 'a' });
    assert.equal(again.status, 200, again.body);
    const other = await call(port, 'POST', '/api/tickets/K-1/answer', { round: 1, choice: 'b' });
    assert.equal(other.status, 409);
    assert.ok(other.ms < 1000, `the refusal took ${other.ms.toFixed(0)} ms`);
  } finally {
    timers.forEach(clearTimeout);
    const closed = new Promise(ok => front.close(ok)); engine.close(); api.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
