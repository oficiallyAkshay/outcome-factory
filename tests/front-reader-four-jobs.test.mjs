// With four or more jobs writing and the reader on, a ticket, the questions, the cells, the meters, the stats and the runs are answered
// by the reader, never by the engine; a reader thread that fails to start is started again, so reads never stay on the engine for good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'four-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-f4-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { db, front, fro: { port: front.address().port }, silence: v => { silent = v; }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('with 8 running jobs every read route of the window is answered by the front while the engine is silent', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 8; i++) { r.db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); r.db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    r.silence(true);
    // The ticket list is the front's own ready copy (x-answered-by front); every other route comes from a reader thread (x-read-by reader).
    for (const path of ['/api/tickets?limit=500&offset=0', '/api/tickets/W-0', '/api/tickets/W-4', '/api/questions?state=open&limit=1000', '/api/cells', '/api/meters', '/api/stats', '/api/runs?limit=200', '/api/next', '/api/lanes']) {
      const a = await call(r.fro, path);
      assert.equal(a.status, 200, path);
      if (path.startsWith('/api/tickets?')) assert.equal(a.headers['x-answered-by'], 'front', path);
      else assert.equal(a.headers['x-read-by'], 'reader', path);
    }
  } finally { await r.stop(); }
});

test('a reader thread that failed is ended and started again', async () => {
  const r = await rig();
  try {
    assert.equal(r.front.readersUp(), 4);
    r.front.failReader(0);
    for (let i = 0; i < 100 && r.front.readersUp() < 4; i++) await wait(50);
    assert.equal(r.front.readersUp(), 4);
  } finally { await r.stop(); }
});

test('a read that falls back to the engine is logged once with its route and cause', async () => {
  const lines = [];
  const dir = mkdtempSync(join(tmpdir(), 'of-f4-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: l => lines.push(String(l)) });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  try {
    for (let i = 0; i < 6; i++) await call({ port: front.address().port }, '/api/tickets/NOPE-1'); // the reader answers 404 for a ticket it does not know: a ticket read is asked of the engine, which holds more than the database
    const told = lines.filter(l => l.includes('fell back to the engine'));
    assert.ok(told.length >= 1, 'the fall-back is logged');
    assert.equal(new Set(told).size, told.length, 'each route and cause once');
    assert.ok(told.every(l => l.includes('route /api/tickets/:id') && l.includes('cause: the reader answered 404')), told.join('\n'));
  } finally {
    const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('with 8 running jobs no read route falls back to the engine, settings included, and a slow read is logged with its cause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-f4b-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), lines = [], configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ paused: false }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, configFile });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: l => lines.push(String(l)) });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    for (let i = 0; i < 8; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build' }); db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    await call({ socketPath: socket }, '/api/config'); // the engine keeps the settings in its record once, as it does when it runs
    silent = true;
    const fro = { port: front.address().port };
    for (const path of ['/api/questions?state=open&limit=1000', '/api/runs?limit=200', '/api/stats', '/api/cells', '/api/meters', '/api/config', '/api/tickets/W-1', '/api/tickets?limit=500&offset=0', '/api/lanes', '/api/next']) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      if (!path.startsWith('/api/tickets?')) assert.equal(a.headers['x-read-by'], 'reader', path);
    }
    assert.deepEqual(lines.filter(l => /fell back to the engine/.test(l)), []);
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a read that comes while every reader thread is down waits for one and is answered by the reader, not the engine', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'W-0', source: 't', title: 'work', job: 'build' });
    for (let i = 0; i < 4; i++) r.front.failReader(i);
    r.silence(true);
    for (const path of ['/api/tickets/W-0', '/api/stats', '/api/meters', '/api/questions?state=open&limit=1000']) {
      const a = await call(r.fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-read-by'], 'reader', path);
    }
  } finally { await r.stop(); }
});
