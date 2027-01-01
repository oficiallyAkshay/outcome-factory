// A read of a page of the ticket list that the front does not keep yet is answered by the reader thread from the list it built on its own
// clock, while the engine is busy and while jobs write: it never waits for the build that a write made necessary (150 to 330 ms at 9,000
// tickets, a second when cold). The page is never older than the newest save the front passed on, and it names the change it holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createFront } from '../src/front.mjs';
import { board } from './fixtures/load-board.mjs';

const TOKEN = 'held-list-token', auth = { authorization: `Bearer ${TOKEN}`, host: '127.0.0.1' };
const call = (opts, path, headers = auth) => new Promise((ok, no) => {
  const req = request({ ...opts, path, method: 'GET', headers }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(p).toString() })); });
  req.on('error', no); req.end();
});
const wait = ms => new Promise(r => setTimeout(r, ms));
// A loaded runner can stall this process for a while: a read that a stall overlapped says nothing of the reader, so it is not counted slow.
const ticks = []; let lastTick = Date.now();
const ticker = () => setInterval(() => { const n = Date.now(); ticks.push([n, n - lastTick]); lastTick = n; if (ticks.length > 20_000) ticks.splice(0, 10_000); }, 10);
const stalled = (from, to) => ticks.some(([at, gap]) => at >= from && at - gap <= to && gap >= 30);
const BODY = 'The ticket text of a live board. '.repeat(40);
const fill = (db, n = 300) => { for (let i = 0; i < n; i++) db.upsertTicket({ id: `L-${i}`, source: 't', title: `list ${i}`, job: 'build', body: BODY }); };

test('the API gives a page from the list it holds, and names the change that list was read at', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hl-')), file = join(dir, 'board.db'), socket = join(dir, 'e.sock');
  const db = open(file), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2 });
  await new Promise(ok => api.listen(socket, ok));
  try {
    fill(db);
    const first = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0');
    const held = Number(first.headers['x-change']);
    db.upsertTicket({ id: 'L-0', source: 't', title: 'list zero, renamed', job: 'build' });
    assert.ok(Number(db.meta('change')) > held, 'the write moved the board');
    const fresh = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0');
    assert.match(fresh.body, /list zero, renamed/, 'a read with no hold sees the write');
    db.upsertTicket({ id: 'L-0', source: 't', title: 'list zero, renamed again', job: 'build' });
    const asHeld = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0', { ...auth, 'x-held-ok': '5000', 'x-saved': '0' });
    assert.equal(asHeld.headers['x-sum-stale'], '1', 'the page says it is cut from the list as it was');
    assert.ok(Number(asHeld.headers['x-change']) < Number(db.meta('change')), 'and names the change it holds, not the board\'s now');
    assert.doesNotMatch(asHeld.body, /renamed again/);
    const behindSave = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0', { ...auth, 'x-held-ok': '5000', 'x-saved': String(db.meta('change')) });
    assert.match(behindSave.body, /renamed again/, 'a list older than the newest save is never sent');
    assert.equal(behindSave.headers['x-sum-stale'], undefined);
    // A quiet board: the list was built longer ago than the hold, but the board had not moved when it was last looked at, so it is that young.
    await wait(400); api.placeCtx();
    db.upsertTicket({ id: 'L-1', source: 't', title: 'list one, renamed', job: 'build' });
    const quiet = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0', { ...auth, 'x-held-ok': '300', 'x-saved': '0' });
    assert.doesNotMatch(quiet.body, /list one, renamed/);
    // Another read that needs the board makes a new memo with no list: a page is still cut from the list as it was, never from a new build.
    db.upsertTicket({ id: 'L-0', source: 't', title: 'list zero, a third name', job: 'build' });
    api.placeCtx();
    const afterMemo = await call({ socketPath: socket }, '/api/tickets?limit=50&offset=0', { ...auth, 'x-held-ok': '5000', 'x-saved': '0' });
    assert.doesNotMatch(afterMemo.body, /a third name/);
    assert.equal(afterMemo.headers['x-sum-stale'], '1');
    assert.equal(afterMemo.headers['x-change'], behindSave.headers['x-change'], 'and it names the change of that list');
  } finally { api.close(); api.closeAllConnections?.(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a new page of the list is answered within 100 ms by the reader while the engine is silent and jobs write', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hl-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const { db, cards } = board(file); // the live board's size: 6,400 tickets, 8 jobs
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'm', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 4000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  const tick = ticker();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const fro = { port: front.address().port };
    assert.equal((await call(fro, '/api/tickets?limit=40&offset=0')).status, 200); // a window reads the list: the reader starts to build it on its clock
    await wait(2500);
    silent = true;
    const slow = []; let held = 0;
    for (let i = 1; i <= 8; i++) {
      for (const id of cards.slice(0, 8)) { db.upsertTicket({ id, source: 'test', title: `moved ${i}`, job: 'build' }); db.addEntry({ ticket: id, kind: 'note', round: 1, key: `w:${i}:${id}`, body: { text: 'a job wrote' } }); } // jobs write: the board moves
      const t = Date.now(), a = await call(fro, `/api/tickets?limit=${200 + i}&offset=${i}`);
      const ms = Date.now() - t;
      assert.equal(a.status, 200);
      assert.equal(a.headers['x-read-by'], 'reader');
      if (ms > 100 && !stalled(t, t + ms)) slow.push(`${i}:${ms}`);
      if (a.headers['x-sum-stale'] === '1') held++; // cut from the list the reader built before the write, never waiting for a new build
      await wait(1100); // the reader's own clock builds the list again
    }
    assert.deepEqual(slow, [], 'reads of a new page that waited over 100 ms');
    assert.ok(held >= 6, `${held} of 8 reads straight after a write were cut from the held list`);
  } finally { clearInterval(tick); const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a page read while the reader builds the list is answered within 100 ms by the other list reader', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-hl-')), socket = join(dir, 'e.sock'), file = join(dir, 'board.db');
  const { db } = board(file);
  const api = createApi(db, { token: TOKEN, lanes: [{ id: 'm', catchAll: true, slots: 8 }], slots: 8 });
  let silent = false;
  const wrapped = createServer((req, res) => { if (silent && req.url.startsWith('/api/')) return; api.emit('request', req, res); });
  await new Promise(ok => wrapped.listen(socket, ok));
  const front = createFront({ socket, token: TOKEN, db: file, everyMs: 20, minGapMs: 0, slowGapMs: 0, sampleMs: 0, probeMs: 60_000, readMs: 4000, log: () => {} });
  await new Promise(ok => front.listen(0, '127.0.0.1', ok));
  front.start();
  const tick = ticker();
  try {
    for (let i = 0; i < 100 && front.readersUp() < 4; i++) await wait(50);
    const fro = { port: front.address().port };
    assert.equal((await call(fro, '/api/tickets?limit=40&offset=0')).status, 200);
    silent = true;
    db.upsertTicket({ id: 'L-v', source: 'test', title: 'moved first', job: 'build' });
    await wait(2600); // both list readers build the list that write made, on their clocks
    front.holdReader(2, 1500, true); // the list reader is in a build: it answers nothing for 1.5 s
    await wait(100);
    db.upsertTicket({ id: 'L-w', source: 'test', title: 'moved', job: 'build' });
    const t = Date.now(), a = await call(fro, '/api/tickets?limit=77&offset=3');
    const ms = Date.now() - t;
    assert.equal(a.status, 200);
    assert.equal(a.headers['x-read-by'], 'reader');
    assert.ok(ms <= 100 || stalled(t, t + ms), `the page waited ${ms} ms for the build`);
  } finally { clearInterval(tick); const closed = new Promise(ok => front.close(ok)); wrapped.close(); api.close(); front.closeAllConnections?.(); wrapped.closeAllConnections?.(); await closed; db.close(); rmSync(dir, { recursive: true, force: true }); }
});
