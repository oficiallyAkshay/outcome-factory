// A read that only the engine can answer (integrations, roles, statuses, notes, phone) is sent from the front's copy of the engine's last answer,
// and a newer one is asked in the background. Was: each of these waited for the engine's busy thread (integrations 100 ms at 8 jobs in the load test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createFront } from '../src/front.mjs';

const TOKEN = 'engine-kept-token';
const call = (port, path) => new Promise((ok, no) => {
  const at = performance.now();
  const req = request({ port, host: '127.0.0.1', path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString(), ms: performance.now() - at })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

test('an engine-only read is sent from the front once kept, and a newer answer is asked in the background', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ek-')), socket = join(dir, 'e.sock');
  let asked = 0, delay = 0;
  const engine = createServer((req, res) => {
    if (!req.url.startsWith('/api/integrations')) { res.writeHead(200, { 'content-type': 'application/json' }); return void res.end('{}'); }
    const n = ++asked;
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ n })); }, delay);
  });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: null, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  const port = front.address().port;
  try {
    delay = 150;
    const first = await call(port, '/api/integrations');
    assert.equal(first.status, 200); assert.equal(first.headers['x-read-by'], 'engine'); assert.ok(first.ms >= 140, 'the first read waits for the engine');
    delay = 400; // the engine is busy from now on
    const second = await call(port, '/api/integrations');
    assert.equal(second.headers['x-read-by'], 'kept'); assert.equal(JSON.parse(second.body).n, 1);
    assert.ok(second.ms < 100, `the second read took ${second.ms.toFixed(0)} ms`);
    assert.equal(asked, 1, 'a copy younger than 5 s asks nobody');
  } finally {
    const closed = new Promise(ok => front.close(ok)); engine.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; rmSync(dir, { recursive: true, force: true });
  }
});

test('an engine answer that is no 200 is passed on and never kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ek-')), socket = join(dir, 'e.sock');
  let asked = 0;
  const engine = createServer((req, res) => { asked++; res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"no feed"}'); });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: null, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  const port = front.address().port;
  try {
    for (let i = 0; i < 2; i++) assert.equal((await call(port, '/api/notes')).status, 503);
    assert.equal(asked >= 2, true, 'each read asked the engine');
  } finally {
    const closed = new Promise(ok => front.close(ok)); engine.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; rmSync(dir, { recursive: true, force: true });
  }
});

test('a plain refusal (409, 501) and the alive read are kept for a short time, so a busy engine never holds them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ek-')), socket = join(dir, 'e.sock');
  let delay = 0; const asked = { roles: 0, alive: 0 };
  const engine = createServer((req, res) => {
    const roles = req.url.startsWith('/api/roles'); asked[roles ? 'roles' : 'alive']++;
    setTimeout(() => { res.writeHead(roles ? 409 : 200, { 'content-type': 'application/json' }); res.end('{"n":' + asked[roles ? 'roles' : 'alive'] + '}'); }, delay);
  });
  await new Promise(ok => engine.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: null, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  const port = front.address().port;
  try {
    for (const path of ['/api/roles', '/api/alive']) {
      delay = 0; await call(port, path);
      delay = 400; // the engine is busy from now on
      const again = await call(port, path);
      assert.equal(again.headers['x-read-by'], 'kept', `${path} is sent from the front`);
      assert.ok(again.ms < 100, `${path} took ${again.ms.toFixed(0)} ms`);
    }
    assert.equal((await call(port, '/api/roles')).status, 409, 'the refusal keeps its status');
    await wait(3300); // alive is kept for 3 s only: an older copy waits for the engine
    delay = 150;
    const old = await call(port, '/api/alive');
    assert.equal(old.headers['x-read-by'], 'engine');
  } finally {
    const closed = new Promise(ok => front.close(ok)); engine.close(); front.closeAllConnections?.(); engine.closeAllConnections?.(); await closed; rmSync(dir, { recursive: true, force: true });
  }
});
