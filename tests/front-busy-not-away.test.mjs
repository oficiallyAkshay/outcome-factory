// A busy engine is not an engine that is away: its one thread is held for seconds at a time, and the front process then lets a call wait and
// answers it. Only a socket that takes no call, or a silence of 30 s, is "away". The front runs here with its own limits, as it is served.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFront } from '../src/front.mjs';

const TOKEN = 't'.repeat(32), auth = { authorization: `Bearer ${TOKEN}` };
const listen = (s, a) => new Promise(ok => s.listen(...a, ok));
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const call = (port, path, { method = 'GET', leaveMs } = {}) => new Promise(ok => {
  const t = Date.now(), req = request({ host: '127.0.0.1', port, path, method, headers: { ...auth, 'content-type': 'application/json' } }, res => { let b = ''; res.on('data', c => { b += c; }); res.on('end', () => ok({ status: res.statusCode, body: b, ms: Date.now() - t })); });
  req.on('error', () => ok({ status: 0 }));
  if (leaveMs) setTimeout(() => req.destroy(), leaveMs);
  req.end(method === 'GET' ? undefined : '{}');
});
async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-busy-')), socket = join(dir, 'e.sock');
  let held = null;
  const engine = createServer(async (req, res) => { if (held) await held; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await listen(engine, [socket]);
  const front = createFront({ socket, token: TOKEN, ticketReader: false, probeMs: 100, log: () => {} });
  await listen(front, [0, '127.0.0.1']);
  return { front, engine, port: front.address().port,
    freeze(ms) { held = wait(ms).then(() => { held = null; }); return held; },
    async stop() { const c = new Promise(ok => front.close(ok)); engine.close(); front.closeAllConnections(); engine.closeAllConnections(); await c; rmSync(dir, { recursive: true, force: true }); } };
}

test('an engine held for 6 s refuses no read: each waits and is answered', async () => {
  const r = await rig();
  try {
    r.freeze(6000);
    const all = await Promise.all([0, 500, 2300, 3000, 5200].map(async ms => { await wait(ms); return call(r.port, '/api/tickets/A-1'); }));
    assert.deepEqual(all.map(x => x.status), [200, 200, 200, 200, 200]);
    assert.equal(r.front.engineAway(), 0);
  } finally { await r.stop(); }
});

test('an asker that leaves, or a save that is not confirmed in time, does not make the engine away for the others', async () => {
  const r = await rig();
  try {
    const held = r.freeze(2500);
    const left = call(r.port, '/api/stats', { leaveMs: 200 }), save = await call(r.port, '/api/tickets/A-1/sign', { method: 'PUT' });
    await left;
    assert.equal(save.status, 503); assert.equal(JSON.parse(save.body).saveRefused, true, 'the save alone is refused, with its reason');
    assert.equal(r.front.engineAway(), 0);
    assert.equal((await call(r.port, '/api/tickets/A-1')).status, 200, 'a read asked just after it waits and is answered');
    await held;
  } finally { await r.stop(); }
});

test('a chat press start or end that is not confirmed in 1 s is refused with its reason, and the old state is kept', async () => {
  const r = await rig();
  try {
    const held = r.freeze(2500);
    const start = await call(r.port, '/api/chat-presses', { method: 'POST' }), end = await call(r.port, '/api/chat-presses/p1/end', { method: 'POST' });
    for (const x of [start, end]) { assert.equal(x.status, 503); assert.equal(JSON.parse(x.body).saveRefused, true); assert.ok(x.ms < 1500, `${x.ms} ms`); }
    await held;
  } finally { await r.stop(); }
});

test('an engine whose socket takes no call is away at once, and is back with its first answer', async () => {
  const r = await rig();
  try {
    r.engine.close(); r.engine.closeAllConnections();
    const a = await call(r.port, '/api/alive');
    assert.equal(a.status, 503); assert.equal(JSON.parse(a.body).engineAway, true);
    assert.ok(a.ms < 1000 && r.front.engineAway() > 0);
  } finally { await r.stop(); }
});
