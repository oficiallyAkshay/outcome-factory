// A lane save (POST /api/lanes/:id) made while a pass holds the engine's thread is confirmed within 1 s, by a reader thread of the front process, and lands in the config file.
// Was: the save went to the engine's thread and waited behind the pass (1,003 ms, 5,007 ms and 8,379 ms live at 18 jobs, 2027-01-02); after the write it also built the whole board again to answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'lane-token';
const wait = ms => new Promise(r => setTimeout(r, ms));
const call = (port, method, path, body) => new Promise((ok, no) => {
  const at = performance.now(), data = body ? Buffer.from(JSON.stringify(body)) : null;
  const req = request({ port, host: '127.0.0.1', path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, origin: 'http://127.0.0.1', ...(data && { 'content-length': data.length }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, ms: performance.now() - at, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(data);
});

test('a lane or settings save in the middle of a pass is confirmed within 1 s, lands in the config file, and a refused one says why', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lane-pass-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ paused: false }));
  const lanes = [{ id: 'main', catchAll: true, slots: 8 }];
  const db = open(file), api = createApi(db, { token: TOKEN, lanes, slots: 8, configFile: config });
  let held = false; const timers = []; // a pass holds the engine's thread: it answers nothing for 3 s
  const engine = createServer((req, res) => { if (held) timers.push(setTimeout(() => api.emit('request', req, res), 3000)); else api.emit('request', req, res); });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, api: { lanes, slots: 8, settingsFile: config }, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  const port = front.address().port;
  try {
    await wait(500);
    held = true;
    const a = await call(port, 'POST', '/api/lanes/main', { mode: 'off' });
    assert.equal(a.status, 200, a.body);
    assert.ok(a.ms < 1000, `the save took ${a.ms.toFixed(0)} ms`);
    assert.equal(a.headers['x-saved-by'], 'reader');
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).lanes.find(l => l.id === 'main').mode, 'off');
    assert.equal(JSON.parse(a.body).lanes.find(l => l.id === 'main').mode, 'off');
    const s = await call(port, 'POST', '/api/lanes/main', { slots: 3 });
    assert.equal(s.status, 200, s.body);
    assert.ok(s.ms < 1000, `the slots save took ${s.ms.toFixed(0)} ms`);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).lanes.find(l => l.id === 'main').slots, 3);
    const cfg = await call(port, 'POST', '/api/config', { paused: true });
    assert.equal(cfg.status, 200, cfg.body);
    assert.ok(cfg.ms < 1000, `the settings save took ${cfg.ms.toFixed(0)} ms`);
    assert.equal(cfg.headers['x-saved-by'], 'reader');
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).paused, true);
    const badCfg = await call(port, 'POST', '/api/config', { nonsense: 1 });
    assert.equal(badCfg.status, 400);
    assert.match(JSON.parse(badCfg.body).error, /unknown field/);
    const bad = await call(port, 'POST', '/api/lanes/main', { mode: 'sideways' });
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.body).error, /not one of live, off/);
    assert.ok(bad.ms < 1000, `the refusal took ${bad.ms.toFixed(0)} ms`);
    const none = await call(port, 'POST', '/api/lanes/nowhere', { mode: 'live' });
    assert.equal(none.status, 404);
    assert.ok(none.ms < 1000, `the unknown lane took ${none.ms.toFixed(0)} ms`);
  } finally {
    timers.forEach(clearTimeout);
    const closed = new Promise(ok => front.close(ok)); engine.close(); api.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('a lane save while the engine restarts or hangs is refused at once with its reason, never left to the window\'s own limit', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lane-away-')), socket = join(dir, 'e.sock');
  const front = createFront({ socket, token: TOKEN, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 100, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  const port = front.address().port;
  let hang = null;
  try {
    // A restart: nothing listens on the engine's socket.
    const gone = await call(port, 'POST', '/api/lanes/main', { mode: 'off' });
    assert.equal(gone.status, 503);
    assert.ok(gone.ms < 1000, `the refusal took ${gone.ms.toFixed(0)} ms`);
    const g = JSON.parse(gone.body);
    assert.equal(g.saveRefused, true);
    assert.match(g.reason, /old value is kept/);
    // A hang: the engine accepts the save and never answers.
    hang = createServer(() => {});
    await new Promise(ok => hang.listen(socket, ok));
    await wait(1200); // the front has forgotten the failed call
    const slow = await call(port, 'POST', '/api/lanes/main', { mode: 'off' });
    assert.equal(slow.status, 503);
    assert.ok(slow.ms < 1500, `the refusal took ${slow.ms.toFixed(0)} ms`);
    const s = JSON.parse(slow.body);
    assert.equal(s.saveRefused, true);
    assert.match(s.reason, /did not answer in time/);
  } finally {
    hang?.closeAllConnections?.(); hang?.close();
    const closed = new Promise(ok => front.close(ok)); front.closeAllConnections?.(); await closed; rmSync(dir, { recursive: true, force: true });
  }
});
