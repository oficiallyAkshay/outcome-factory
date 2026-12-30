// A read of one ticket by its id gets a fast answer or a fast refusal. After a save passed through the front, a kept ticket waits a moment
// for the helper's newer answer and is still the front's; a silent engine never holds a ticket read longer than the read limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'fast-read-token', auth = { authorization: `Bearer ${TOKEN}` };
const call = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(body);
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig({ hang = () => false, readMs = 300, silentMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-fr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 2 });
  const wrapped = createServer((req, res) => { if (hang(req)) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs, silentMs, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  return { db, port: front.address().port, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('a kept ticket read just after a save is the front\'s, with the save in it', async () => {
  const r = await rig();
  try {
    for (const id of ['F-1', 'F-2']) r.db.upsertTicket({ id, source: 't', title: id });
    for (const id of ['F-1', 'F-2']) await call(r.port, `/api/tickets/${id}`, { headers: auth });
    await wait(200);
    let front = 0;
    for (let i = 0; i < 20; i++) {
      const put = await call(r.port, '/api/tickets/F-1/notes', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: `note ${i}`, key: `k${i}` }) });
      const a = await call(r.port, '/api/tickets/F-2', { headers: auth });
      assert.equal(a.status, 200);
      if (put.status < 300) assert.ok(Number(a.headers['x-change']) >= Number(put.headers['x-change'] ?? 0), 'not older than the save');
      if (a.headers['x-answered-by'] === 'front') front++;
    }
    assert.ok(front >= 18, `${front} of 20 reads after a save were the front's`);
  } finally { await r.stop(); }
});

test('a ticket read of an engine that stays silent is refused within the silence limit', async () => {
  let silent = false;
  const r = await rig({ hang: req => silent && req.url.startsWith('/api/tickets/'), silentMs: 300 });
  try {
    r.db.upsertTicket({ id: 'F-3', source: 't', title: 'three' });
    silent = true;
    const t = Date.now(), a = await call(r.port, '/api/tickets/F-3', { headers: auth });
    assert.equal(a.status, 503);
    assert.ok(Date.now() - t < 1500, `refused after ${Date.now() - t} ms`);
  } finally { await r.stop(); }
});
