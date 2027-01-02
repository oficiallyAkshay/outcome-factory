// Two reads of the window that were slow at 4 or more jobs without the front knowing: a read the window gave up before an answer came (or one the
// front answered with a fault) counted nowhere, and the settings read waited behind the reader's other lists. The front now tells the engine of
// each lost read as a window time row, and sends the settings from memory as it sends the other sums.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'lost-token';
const call = (opts, path, { method = 'GET', body } = {}) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method, headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}`, ...(body && { 'content-type': 'application/json' }) } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end(body);
});
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rig({ hold = () => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-lost-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db'), configFile = join(dir, 'config.json'), times = join(dir, 'state', 'window-times.jsonl');
  writeFileSync(configFile, JSON.stringify({ paused: false, cards: { reviews: true } }));
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 8 }], slots: 8, configFile, windowTimes: times });
  const wrapped = createServer((req, res) => { if (hold(req)) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, api: { settingsFile: configFile }, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
  return { times, port: front.address().port, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}

test('a read the window gives up before an answer comes is told to the engine as a slow read', async () => {
  const r = await rig({ hold: req => req.url.startsWith('/api/integrations') });
  try {
    // The engine holds this read (it answers nothing): the window gives up after 150 ms.
    await new Promise(ok => { const q = request({ port: r.port, path: '/api/integrations', headers: { host: '127.0.0.1', authorization: `Bearer ${TOKEN}` } }); q.on('error', ok); q.end(); setTimeout(() => q.destroy(), 150); });
    assert.equal((await call({ port: r.port }, '/api/lanes')).status, 200); // an answered read is told as a fast read that names the reader
    // A loaded runner can stall the front's own thread: that is a row of its own (`front-loop`), not a read, and its row can make the file first.
    const rowsOf = () => (existsSync(r.times) ? readFileSync(r.times, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []).filter(x => x.what !== 'front-loop' && !(x.ok && x.by === 'reader'));
    for (let i = 0; i < 40 && !rowsOf().length; i++) await wait(100);
    const rows = rowsOf();
    assert.equal(rows.length, 1, 'one row besides the answered reads: the read that was given up');
    assert.equal(rows[0].kind, 'read'); assert.equal(rows[0].ok, false); assert.equal(rows[0].what, 'GET integrations');
    assert.ok(rows[0].ms >= 100, 'it names how long the read waited'); assert.ok(['reader', 'kept', 'engine'].includes(rows[0].by), 'and the process it was asked of');
  } finally { await r.stop(); }
});

test('the settings read is sent from memory, and a save of the settings is never read behind', async () => {
  const r = await rig();
  try {
    const first = await call({ port: r.port }, '/api/config');
    assert.equal(first.status, 200); assert.equal(first.headers['x-read-by'], 'reader');
    const again = await call({ port: r.port }, '/api/config');
    assert.equal(again.headers['x-sum-stale'], '1', 'the second read is a copy from memory');
    assert.equal(again.headers['x-answered-by'], 'front');
    const put = await call({ port: r.port }, '/api/config', { method: 'POST', body: JSON.stringify({ paused: true, by: 'tester', why: 'a test' }) });
    assert.equal(put.status, 200);
    const after = await call({ port: r.port }, '/api/config');
    assert.equal(JSON.parse(after.body).paused, true, 'the read after a save holds the save');
    // The save's own copy carries the pauses of the copy before it, and is sent when the reader is slow to answer (40 ms): a loaded runner sends it. The reader's next answer holds the pause.
    let pauses = JSON.parse(after.body).pauses.length;
    for (let i = 0; i < 40 && pauses !== 1; i++) { await wait(50); pauses = JSON.parse((await call({ port: r.port }, '/api/config')).body).pauses.length; }
    assert.equal(pauses, 1, 'the pause of the save is in the settings read soon after');
  } finally { await r.stop(); }
});
