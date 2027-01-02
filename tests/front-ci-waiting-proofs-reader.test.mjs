// With a reader up, the checks of a ticket (GET /api/tickets/:id/ci), GET /api/waiting and GET /api/tickets/:id/proofs are answered by the reader, never
// the engine, at 4 or more jobs; the answers equal the engine's. A list read that one reader thread fails goes to the other before the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'ci-wait-token';
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'of-ciw-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), asked = [];
  const githubFor = () => ({ view: async n => { asked.push(n); return { state: 'OPEN', url: 'https://example.test/pull/28', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] }; } });
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, githubFor });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/') && !/\/ci$/.test(req.url)) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  await call({ socketPath: socket }, '/api/version');
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { db, api, front, asked, engine: { socketPath: socket }, fro: { port: front.address().port }, silence: v => { silent = v; }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

const fill = r => {
  r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen\n- It is kept' });
  for (let i = 0; i < 8; i++) { r.db.upsertTicket({ id: `W-${i}`, source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 }); r.db.startRun({ id: `W-${i}#1`, ticket: `W-${i}`, job: 'build', lane: 'main' }); }
  r.db.setPr('W-0#1', 28);
};

test('at 8 jobs the checks, the waiting list and the proofs of a ticket are the reader\'s, equal to the engine\'s answer', async () => {
  const r = await rig();
  try {
    fill(r);
    const strip = b => { const o = JSON.parse(b); delete o.made; return o; };
    await call(r.engine, '/api/tickets/W-0/ci'); // the engine asks GitHub in the background and keeps the copy in the database
    for (let i = 0; i < 100 && !r.asked.length; i++) await wait(20);
    await wait(50);
    const want = { ci: JSON.parse((await call(r.engine, '/api/tickets/W-0/ci')).body), waiting: strip((await call(r.engine, '/api/waiting')).body), proofs: JSON.parse((await call(r.engine, '/api/tickets/G-1/proofs')).body) };
    assert.equal(want.ci.ci, 'pass');
    assert.equal(want.proofs.lines.length, 2);
    r.silence(true); // the engine answers none of the three from here
    const ci = await call(r.fro, '/api/tickets/W-0/ci'), waiting = await call(r.fro, '/api/waiting'), proofs = await call(r.fro, '/api/tickets/G-1/proofs');
    for (const a of [ci, waiting, proofs]) { assert.equal(a.status, 200); assert.equal(a.headers['x-read-by'], 'reader'); }
    const { ci_stale, ...got } = JSON.parse(ci.body), { ci_stale: _s, ...held } = want.ci;
    assert.deepEqual(got, held, 'the checks equal the engine\'s');
    assert.deepEqual(strip(waiting.body), want.waiting);
    assert.deepEqual(JSON.parse(proofs.body), want.proofs);
    assert.equal((await call(r.fro, '/api/tickets/NOPE/proofs')).status, 404);
  } finally { await r.stop(); }
});

test('a list read that one reader thread fails is answered by the other, not by the engine', async () => {
  const r = await rig();
  try {
    fill(r);
    r.silence(true);
    const path = '/api/tickets?limit=4&offset=3';
    r.front.failReader(2); // the first list reader ends and starts again within a moment
    const a = await call(r.fro, path);
    assert.equal(a.status, 200);
    assert.equal(a.headers['x-read-by'], 'reader');
    assert.equal(JSON.parse(a.body).length, 4);
  } finally { await r.stop(); }
});
