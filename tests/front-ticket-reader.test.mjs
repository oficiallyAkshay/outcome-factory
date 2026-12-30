// A read of one ticket is answered by the front process's reader thread from the database, so it never waits for the engine: not for
// a pass, a sum or a lock its thread holds. The reader's answer is the engine's after every kind of change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';

const TOKEN = 'reader-token', auth = { authorization: `Bearer ${TOKEN}` };
const call = (opts, path) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers: { host: '127.0.0.1', ...auth } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
const lanes = [{ id: 'main', catchAll: true, slots: 1 }];

async function rig({ hang = () => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-ftr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes, slots: 2 });
  const wrapped = createServer((req, res) => { if (hang(req)) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const eng = { socketPath: socket };
  await call(eng, '/api/version'); // an engine writes its facts (the layout) as it answers
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 800, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  for (let i = 0; i < 100 && !front.ticketReaderUp(); i++) await wait(50);
  return { db, file, front, eng, fro: { port: front.address().port }, async stop() {
    const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true });
  } };
}
const norm = b => { const j = JSON.parse(b); delete j.at; return JSON.stringify(j); };

test('a ticket never read before is answered while the engine does not answer at all', async () => {
  let silent = false;
  const r = await rig({ hang: req => silent && req.url.startsWith('/api/') });
  try {
    for (let i = 0; i < 30; i++) r.db.upsertTicket({ id: `R-${i}`, source: 't', title: `t${i}`, job: 'build' });
    assert.ok(r.front.ticketReaderUp(), 'the reader thread is up');
    silent = true;
    const waits = [];
    for (let i = 0; i < 30; i++) {
      const t = Date.now(), a = await call(r.fro, `/api/tickets/R-${i}`);
      waits.push(Date.now() - t);
      assert.equal(a.status, 200, `ticket R-${i}`);
      assert.equal(JSON.parse(a.body).id, `R-${i}`);
    }
    waits.sort((a, b) => a - b);
    assert.ok(waits[28] < 300, `the slowest of 30 took ${waits[29]} ms, the second slowest ${waits[28]} ms`);
  } finally { await r.stop(); }
});

test('the reader answers as the engine does after each kind of change', async () => {
  const r = await rig();
  try {
    const same = async id => {
      const a = await call(r.fro, `/api/tickets/${id}`), b = await call(r.eng, `/api/tickets/${id}`);
      assert.equal(a.status, b.status, id);
      assert.equal(norm(a.body), norm(b.body), `${id} differs`);
    };
    r.db.upsertTicket({ id: 'G-1', source: 't', title: 'outcome', job: 'review', body: 'Goal.\n\n## Done when\n\n- It is seen\n- It is counted' });
    r.db.readLines('G-1', ['It is seen', 'It is counted']);
    r.db.upsertTicket({ id: 'W-1', source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 });
    r.db.upsertTicket({ id: 'W-2', source: 't', title: 'work two', job: 'build', parent: 'G-1', outcome: 'G-1', line: 2, blockers: ['W-1'] });
    for (let i = 0; i < 12; i++) {
      await same('G-1'); await same('W-1'); await same('W-2');
      if (i % 4 === 0) r.db.upsertTicket({ id: 'W-1', source: 't', title: 'work', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1, intent: i % 8 === 0 ? 'closed' : 'open' });
      else if (i % 4 === 1) r.db.addEntry({ ticket: 'W-1', kind: 'note', round: 1, key: `n${i}`, body: { text: `note ${i}` } });
      else if (i % 4 === 2) r.db.startRun({ id: `W-1#${i}`, ticket: 'W-1', job: 'build', lane: 'main', ttl: 1e9, owner: 'o' });
      else r.db.judgeLines('G-1', `W-1#${i - 1}`, [{ line: 1, state: i % 8 === 3 ? 'met' : 'not met', value: '1', evidence: 'seen' }]);
    }
    assert.equal((await call(r.fro, '/api/tickets/G-1')).headers['x-answered-by'], 'front');
    assert.equal((await call(r.fro, '/api/tickets/NOPE')).status, 404);
  } finally { await r.stop(); }
});

test('with no reader thread the read goes the way it went before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-ftr-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes, slots: 2 });
  await new Promise(ok => api.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, ticketReader: false, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  try {
    db.upsertTicket({ id: 'R-9', source: 't', title: 'nine', job: 'build' });
    assert.equal(front.ticketReaderUp(), false);
    const a = await call({ port: front.address().port }, '/api/tickets/R-9');
    assert.equal(a.status, 200);
    assert.equal(JSON.parse(a.body).id, 'R-9');
  } finally { const closed = new Promise(ok => front.close(ok)); api.close(); front.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a killed reader thread: reads are answered at once by the engine, and the thread is up again after a moment', async () => {
  const r = await rig();
  try {
    r.db.upsertTicket({ id: 'K-1', source: 't', title: 'kill', job: 'build' });
    assert.equal((await call(r.fro, '/api/tickets/K-1')).headers['x-answered-by'], 'front');
    await r.front.killTicketReader();
    for (let i = 0; i < 20 && r.front.ticketReaderUp(); i++) await wait(10);
    assert.equal(r.front.ticketReaderUp(), false, 'the thread is down');
    const a = await call(r.fro, '/api/tickets/K-1');
    assert.equal(a.status, 200);
    assert.equal(JSON.parse(a.body).id, 'K-1');
    for (let i = 0; i < 100 && !r.front.ticketReaderUp(); i++) await wait(50);
    assert.ok(r.front.ticketReaderUp(), 'the thread restarted');
    r.db.upsertTicket({ id: 'K-2', source: 't', title: 'after', job: 'build' });
    const b = await call(r.fro, '/api/tickets/K-2');
    assert.equal(b.status, 200);
    assert.equal(b.headers['x-answered-by'], 'front');
    // killed again: the round holds twice
    await r.front.killTicketReader();
    for (let i = 0; i < 100 && !r.front.ticketReaderUp(); i++) await wait(50);
    assert.equal((await call(r.fro, '/api/tickets/K-2')).headers['x-answered-by'], 'front');
  } finally { await r.stop(); }
});

test('a write lock held on the database by other work does not hold a ticket read', async () => {
  const r = await rig();
  const other = new DatabaseSync(r.file);
  try {
    r.db.upsertTicket({ id: 'L-1', source: 't', title: 'lock', job: 'build' });
    other.exec('PRAGMA busy_timeout=100');
    other.exec('BEGIN IMMEDIATE'); // a writer holds the one write lock, as a long pass does
    const waits = [];
    for (let i = 0; i < 20; i++) {
      const t = Date.now(), a = await call(r.fro, '/api/tickets/L-1');
      waits.push(Date.now() - t);
      assert.equal(a.status, 200);
      assert.equal(a.headers['x-answered-by'], 'front');
      assert.equal(JSON.parse(a.body).id, 'L-1');
    }
    waits.sort((a, b) => a - b);
    assert.ok(waits[18] < 300, `the second slowest of 20 took ${waits[18]} ms under the lock`);
    other.exec('ROLLBACK');
    r.db.upsertTicket({ id: 'L-2', source: 't', title: 'after', job: 'build' });
    assert.equal((await call(r.fro, '/api/tickets/L-2')).status, 200);
  } finally { try { other.close(); } catch {} await r.stop(); }
});
