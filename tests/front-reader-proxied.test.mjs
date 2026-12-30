// A read that comes through the private-network proxy (the window on another machine reaches the engine so) is answered by the reader
// thread like one from this machine, with 8 jobs running and the engine silent. The reader holds the proxy's rules: a login that is not
// allowed is refused, never answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'proxied-token', HOST = 'box.example.test', PROXY = { logins: ['someone@example.test'], origin: `https://${HOST}` };
const call = (opts, path, headers = {}) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: HOST, authorization: `Bearer ${TOKEN}`, 'tailscale-user-login': 'someone@example.test', 'x-forwarded-for': 'client', origin: `https://${HOST}`, ...headers } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-fp-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), lanes = [{ id: 'main', catchAll: true, slots: 8 }], api = createApi(db, { token: TOKEN, lanes, slots: 8, proxy: PROXY });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, api: { proxy: PROXY }, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 5; i++) await wait(50);
  return { db, fro: { port: front.address().port }, silence: v => { silent = v; }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('with 8 jobs running, every window read through the proxy is answered by the reader while the engine is silent', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen' });
    for (let i = 0; i < 8; i++) { r.db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); r.db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
    r.silence(true);
    for (const path of ['/api/tickets?limit=500&offset=0', '/api/tickets/W-0', '/api/questions?state=open&limit=1000', '/api/cells', '/api/meters', '/api/stats', '/api/runs?limit=200', '/api/next', '/api/lanes']) {
      const a = await call(r.fro, path);
      assert.equal(a.status, 200, path);
      assert.equal(a.headers['x-read-by'], 'reader', path);
      assert.equal(a.headers['access-control-allow-origin'], `https://${HOST}`, path);
      assert.ok(a.headers['x-change'], path);
    }
  } finally { await r.stop(); }
});

test('a read through the proxy by a login that is not allowed is refused, never answered from the reader', async () => {
  const r = await rig();
  try {
    const a = await call(r.fro, '/api/stats', { 'tailscale-user-login': 'other@example.test' });
    assert.equal(a.status, 403);
    assert.notEqual(a.headers['x-read-by'], 'reader');
  } finally { await r.stop(); }
});
