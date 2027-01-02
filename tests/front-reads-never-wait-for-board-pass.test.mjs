// A slow board pass in progress (every reader thread held busy for 1.5 s here, as a board build at 4 or more jobs holds one) delays none of the nine
// reads of the window: each is answered from what the front holds, also right after a save of the window and for a ticket the window read before.
// Was: the why of a ticket was never held and waited for a reader thread (0 of 2 within 100 ms live, 2026-12-31); a sum behind the front's newest save, and every read of a ticket, waited for a reader thread (stats median 2.2 s live).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const PATHS = ['/api/tickets/W-1/why', '/api/stats', '/api/cells', '/api/lanes', '/api/next', '/api/tickets/W-1', '/api/meters', '/api/questions?state=open&limit=1000', '/api/runs?limit=200', '/api/tickets?limit=500&offset=0'];

test('a slow board pass in progress delays none of the ten reads, also right after a save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pass-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8 });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 4; i++) { db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    for (const path of PATHS) assert.equal((await call(fro, path)).status, 200, path); // the window has read each once
    // A save of the window on another ticket, and a change of the board: the held copies are behind them.
    assert.equal((await call(fro, '/api/tickets/W-2/notes', 'POST', { text: 'saved from the window', key: 'k1' })).status < 300, true);
    db.noteAct('W-0#1', 'a step');
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    for (const path of PATHS) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a board pass`);
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// Was: a save of the settings dropped the copy of GET config, so the next read waited for a reader thread behind the pass (1.5 s here; 456 to 3,485 ms live at 0 to 3 jobs).
test('GET stats and GET config answer within 100 ms right after a save of the settings, while a board pass holds every reader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pass-cfg-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ paused: false }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, configFile });
  const wrapped = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, api: { settingsFile: configFile }, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 3000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const fro = { port: front.address().port };
  try {
    for (const path of ['/api/stats', '/api/config']) assert.equal((await call(fro, path)).status, 200, path);
    assert.equal((await call(fro, '/api/config', 'POST', { paused: true, by: 'tester', why: 'a test' })).status, 200);
    for (let i = 0; i < 4; i++) front.holdReader(i, 1500);
    await wait(30);
    for (const path of ['/api/stats', '/api/config']) {
      const a = await call(fro, path);
      assert.equal(a.status, 200, path);
      assert.ok(a.ms < 100, `${path} waited ${a.ms.toFixed(0)} ms behind a board pass`);
      assert.notEqual(a.headers['x-read-by'], 'engine', path);
      if (path === '/api/config') assert.equal(JSON.parse(a.body).paused, true, 'the answer holds the save');
    }
  } finally {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});
