// A read the front answers in more than 100 ms is told to the engine as a `slow` window time row that names what it waited on, so the cause of
// each slow read is read from the record, not guessed. A row with a `why` outside the list is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { check } from '../src/window-times.mjs';

const TOKEN = 'slow-token';
const call = (port, path) => new Promise((ok, no) => {
  const req = request({ port, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { res.resume(); res.on('end', () => ok(res)); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('a read over 100 ms is recorded as a slow row with the process that answered and what it waited on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-slow-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), times = join(dir, 'state', 'window-times.jsonl');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, windowTimes: times });
  const wrapped = createServer((req, res) => { if (req.url.startsWith('/api/integrations')) return void setTimeout(() => api.emit('request', req, res), 250); api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const told = [];
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: l => told.push(String(l)) });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const port = front.address().port;
    await call(port, '/api/lanes'); // fast: a plain read row that names the reader, never a slow row
    await call(port, '/api/integrations'); // the engine takes 250 ms
    const rowsOf = () => existsSync(times) ? readFileSync(times, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    // A stall row of the front's own thread can make the file before the slow read's row is written: wait for the read's row.
    for (let i = 0; i < 50 && !rowsOf().some(r => r.what === 'GET integrations'); i++) await wait(100);
    const all = rowsOf();
    // A loaded runner can stall the front's own thread: that is a row of its own (`front-loop`), and it slows the fast read too. Without such a stall the fast read has no row.
    const stalled = all.some(r => r.what === 'front-loop');
    const rows = all.filter(r => r.what !== 'front-loop' && !(r.kind === 'read' && r.ok && r.by === 'reader') && (!stalled || r.what === 'GET integrations'));
    assert.equal(rows.length, 1, 'one row: the slow read');
    assert.equal(rows[0].kind, 'slow'); assert.equal(rows[0].ok, true); assert.equal(rows[0].what, 'GET integrations');
    assert.ok(told.some(l => /front slow read: route GET integrations, answered by engine, waited on engine/.test(l)), told.join('\n'));
    assert.equal(rows[0].by, 'engine'); assert.equal(rows[0].why, 'engine'); assert.ok(rows[0].ms >= 100);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a window time row takes a why only from the list', () => {
  const row = { at: 1, kind: 'slow', ms: 150, ok: true, what: 'GET tickets', by: 'reader' };
  assert.equal(check({ ...row, why: 'reader-busy' }, 4).why, 'reader-busy');
  assert.equal(check({ ...row, why: 'front-loop' }, 4).why, 'front-loop');
  for (const why of ['reader-down', 'not-owner', 'reader-never-up']) assert.equal(check({ ...row, why }, 4).why, why);
  assert.throws(() => check({ ...row, why: 'bad' }, 4), /why is one of/);
});

test('a slow row may carry the split of its time: what the reader took and what the front took', () => {
  const row = { at: 1, kind: 'slow', ms: 150, ok: true, what: 'GET stats', by: 'reader', why: 'other' };
  const got = check({ ...row, answer: 120, front: 30 }, 4);
  assert.equal(got.answer, 120); assert.equal(got.front, 30);
  assert.throws(() => check({ ...row, answer: -1 }, 4), /answer is a number/);
  assert.equal(check(row, 4).answer, undefined);
});

// A window read route the engine answers with no try of the reader was named 'engine', like a route only the engine answers: a token the front did not take for the owner's
// is named so, and the record of a reader that was down (a row the list refused) is kept.
test('a window read route answered by the engine names why the reader was not asked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-slow-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), times = join(dir, 'state', 'window-times.jsonl');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, windowTimes: times });
  const late = new Set(), wrapped = createServer((req, res) => { if (req.url.startsWith('/api/stats')) return void late.add(setTimeout(() => api.emit('request', req, res), 250)); api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  const get = (port, auth) => new Promise((ok, no) => { const r = request({ port, path: '/api/stats', method: 'GET', headers: { host: '127.0.0.1', authorization: auth } }, res => { res.resume(); res.on('end', ok); }); r.on('error', no); r.end(); });
  const rowsOf = () => existsSync(times) ? readFileSync(times, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.what === 'GET stats') : [];
  try {
    const port = front.address().port;
    await get(port, 'Bearer not-the-token');
    for (let i = 0; i < 50 && rowsOf().length < 1; i++) await wait(100);
    assert.equal(rowsOf()[0]?.why, 'not-owner');
  } finally {
    for (const t of late) clearTimeout(t); const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
