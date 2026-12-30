// GET /api/tickets?closed=short sends each closed ticket as a short row, so the first read of a large board is small: the text and
// lines of closed tickets are most of the list's bytes. Every ticket stays in the list, and a reader that does not ask reads the
// same bytes as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const SHORT = ['id', 'title', 'stage', 'intent', 'parent', 'line', 'created', 'opened', 'updated', 'blockers', 'short'];
const TEXT = 'What the ticket asks for, in the words of a board ticket.\n\n## Done when\n\n- The first thing is seen\n- The second thing is counted';

async function serve(db) {
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  // Every page of the list, as the app reads it: the rows, the bytes of each page and the count the header gives.
  const list = async (query = '', size = 500) => {
    const rows = [], pages = [];
    for (let off = 0, total = 1; off < total; off += size) {
      const r = await fetch(`${base}/api/tickets?limit=${size}&offset=${off}${query}`);
      assert.equal(r.status, 200);
      total = Number(r.headers.get('x-total-count'));
      pages.push(Buffer.from(await r.arrayBuffer()));
      rows.push(...JSON.parse(pages.at(-1)));
    }
    return { rows, pages, bytes: pages.reduce((n, p) => n + p.length, 0) };
  };
  return { srv, base, list };
}

// Two outcomes: one open with closed, cancelled and open tickets under it, one closed with its tickets closed.
function board() {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 't', title: 'open outcome', job: 'review', body: TEXT });
  db.upsertTicket({ id: 'G-2', source: 't', title: 'closed outcome', job: 'review', body: TEXT, intent: 'closed' }); // a card of its own: whole in the short list
  for (let i = 0; i < 6; i++) db.upsertTicket({ id: `A-${i}`, source: 't', title: `closed ${i}`, job: 'build', parent: 'G-1', outcome: 'G-1', line: 1 + (i % 2), body: TEXT, intent: 'closed', rank: 50 - i });
  db.upsertTicket({ id: 'A-6', source: 't', title: 'cancelled', job: 'build', parent: 'G-1', outcome: 'G-1', line: 2, body: TEXT, intent: 'cancelled' });
  db.upsertTicket({ id: 'A-7', source: 't', title: 'open, waits on a closed and an open ticket', job: 'build', parent: 'G-1', outcome: 'G-1', line: 2, body: TEXT, blockers: ['A-0', 'A-8'] });
  db.upsertTicket({ id: 'A-8', source: 't', title: 'open', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1, body: TEXT });
  db.upsertTicket({ id: 'A-9', source: 't', title: 'closed, waited on a closed ticket', job: 'build', parent: 'G-1', outcome: 'G-1', line: 1, body: TEXT, intent: 'closed', blockers: ['A-1'] });
  for (let i = 0; i < 3; i++) db.upsertTicket({ id: `B-${i}`, source: 't', title: `closed under closed ${i}`, job: 'build', parent: 'G-2', outcome: 'G-2', line: 1, body: TEXT, intent: 'closed' });
  return db;
}

test('closed-short-rows: every closed ticket is in the short list at its place, with its state, parent, line and times', async () => {
  const { srv, list } = await serve(board());
  try {
    const full = await list(), short = await list('&closed=short');
    assert.deepEqual(short.rows.map(t => t.id), full.rows.map(t => t.id), 'the same tickets in the same order');
    const closed = full.rows.filter(t => ['done', 'stopped'].includes(t.stage));
    assert.equal(closed.length, 12, 'the board holds 12 closed tickets: 10 done under two outcomes, 1 stopped, 1 closed outcome');
    for (const t of full.rows) {
      const s = short.rows.find(x => x.id === t.id);
      if (!closed.includes(t) || t.id === 'G-2') { assert.deepEqual(s, t, `${t.id}, open or a card of its own, keeps its whole row`); continue; }
      assert.deepEqual(Object.keys(s), SHORT, `${t.id} is a short row`);
      assert.deepEqual(s, { ...Object.fromEntries(SHORT.map(k => [k, t[k]])), short: true }, `${t.id} carries the same values as its whole row`);
    }
    // No count goes missing: by stage, by parent and by Done-when line, the short list counts what the whole list counts.
    const count = (rows, key) => { const n = {}; for (const t of rows) n[key(t)] = (n[key(t)] ?? 0) + 1; return n; };
    for (const key of [t => t.stage, t => `${t.parent}:${t.stage}`, t => `${t.parent}:${t.line}:${t.stage}`]) assert.deepEqual(count(short.rows, key), count(full.rows, key));
    // No blocker goes missing: each blocker an open ticket names is a row of the list, with its state.
    const byId = new Map(short.rows.map(t => [t.id, t]));
    assert.deepEqual(byId.get('A-7').blockers.map(b => byId.get(b)?.stage), ['done', byId.get('A-8').stage]);
    assert.deepEqual(byId.get('A-9').blockers, ['A-1'], 'a closed ticket keeps the ids it waited on');
    assert.equal(byId.get('A-6').stage, 'stopped');
    assert.ok(short.bytes < full.bytes);
  } finally { srv.close(); }
});

test('closed-short-rows: the pages and the total are the same with and without short rows', async () => {
  const { srv, base, list } = await serve(board());
  try {
    const full = await list('', 5), short = await list('&closed=short', 5);
    assert.equal(short.pages.length, full.pages.length);
    assert.deepEqual(short.rows.map(t => t.id), full.rows.map(t => t.id));
    const r = await fetch(`${base}/api/tickets?closed=short`);
    assert.equal(r.headers.get('x-total-count'), String(full.rows.length));
  } finally { srv.close(); }
});

test('closed-short-rows: a reader that does not ask for short rows reads the same bytes, before and after a short read', async () => {
  const db = board(), { srv, base, list } = await serve(db);
  try {
    const before = await list('', 5);
    await list('&closed=short', 5);
    const after = await list('', 5);
    assert.deepEqual(after.pages, before.pages, 'a short read changes no byte of the whole list');
    for (const t of before.rows) for (const k of ['body', 'blockers', 'lines', 'explain', 'labels', 'heldBy']) assert.ok(k in t, `${t.id} has ${k} in the whole list`);
    assert.ok(before.rows.every(t => !('short' in t)));
    // The whole list holds what the store holds for a closed ticket: its text among it.
    assert.equal(before.rows.find(t => t.id === 'A-0').body, TEXT);
    assert.equal(before.rows.find(t => t.id === 'G-2').lines.length, 2);
    // After a board change too: both lists are built again, each in its own shape.
    db.upsertTicket({ id: 'A-9', source: 't', title: 'new and closed', job: 'build', parent: 'G-1', outcome: 'G-1', body: TEXT, intent: 'closed' });
    const full = await list(), short = await list('&closed=short');
    assert.equal(full.rows.find(t => t.id === 'A-9').body, TEXT);
    assert.equal(short.rows.find(t => t.id === 'A-9').short, true);
    assert.equal((await fetch(`${base}/api/tickets?closed=all`)).status, 400, 'an unknown value is refused');
  } finally { srv.close(); }
});

test('closed-short-rows: a short row opens whole through GET /api/tickets/:id', async () => {
  const { srv, base, list } = await serve(board());
  try {
    const row = (await list('&closed=short')).rows.find(t => t.id === 'B-0');
    assert.equal(row.short, true);
    assert.equal(row.body, undefined);
    const t = await (await fetch(`${base}/api/tickets/${row.id}`)).json();
    assert.equal(t.body, TEXT);
  } finally { srv.close(); }
});

test('closed-short-rows: a closed ticket that a run works on now keeps its whole row', async () => {
  const db = board(), { srv, list } = await serve(db);
  try {
    db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'report', lane: 'm', ttl: 60_000, owner: 'job' });
    db.setStep('B-1#1', 'report/write', 'running');
    const full = await list(), short = await list('&closed=short');
    const whole = full.rows.find(t => t.id === 'B-1');
    assert.ok(whole.now, 'the list shows the run on the closed ticket');
    assert.deepEqual(short.rows.find(t => t.id === 'B-1'), whole);
    assert.equal(short.rows.find(t => t.id === 'B-0').short, true);
  } finally { srv.close(); }
});

// A board the size of the live one (tests/fixtures/serve-idle.mjs): 3,200 tickets of about 2.7 KB of text and two lines of 0.8 KB
// each, about 10 MB as a whole list here. 400 of them are open and 2,800 closed. The first read is every page of the short list, 500
// a page as the app reads it: about 1.9 MB, an open ticket about 3.4 KB and a short row about 0.2 KB.
test('closed-short-rows: the whole first read of a board of 3,200 tickets is under 3 MB', async () => {
  const BODY = 'The ticket text of a live board, as long as the mean one with its lines. '.repeat(36);
  const DETAIL = 'How the line is measured, where its reading comes from and what counts as met, as a live line says it. '.repeat(7);
  const db = open(undefined, { log: () => {} });
  db.tx(() => {
    for (let g = 0; g < 160; g++) {
      const done = g >= 20; // 20 open outcomes of 20 tickets: 400 open tickets
      db.upsertTicket({ id: `G-${g}`, source: 't', title: `Outcome ${g} of the board, with a title as long as a live one`, job: 'review', body: BODY, intent: done ? 'closed' : 'open' });
      db.readLines(`G-${g}`, ['The first thing is seen on the', 'The second thing is counted on the'].map(l => ({ text: `${l} G-${g}`, detail: DETAIL })));
      for (let k = 0; k < 19; k++) db.upsertTicket({ id: `K-${g}-${k}`, source: 't', title: `Ticket ${g}.${k} of the board, with a title as long as a live one`, body: BODY, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, line: 1 + (k % 2), intent: done ? 'closed' : 'open', rank: g * 100 + k });
    }
  });
  const { srv, list } = await serve(db);
  try {
    const full = await list(), short = await list('&closed=short');
    assert.equal(short.rows.length, 3200);
    assert.equal(short.rows.filter(t => t.short).length, 2660, 'every closed ticket under an outcome is a short row');
    assert.equal(short.rows.filter(t => !t.short).length, 540, 'the 400 open tickets and the 140 closed outcomes are whole');
    assert.ok(full.bytes > 8_000_000, `the whole list is ${full.bytes} bytes: the board is as heavy as a live one`);
    assert.ok(short.bytes < 3_000_000, `the first read is ${short.bytes} bytes, of ${full.bytes} whole`);
    if (process.env.OF_SHORT_SIZES) console.log(`whole ${full.bytes} bytes, short ${short.bytes} bytes`);
  } finally { srv.close(); }
});

// The light-window change: off, a short request is answered with the full list; on, a page adds one clean reading in 5 minutes, and each read of the whole
// short list (the live look) adds one.
test('light-window: off serves the full list; on serves short rows and reads a page once in a while, the whole list each time', async () => {
  const readings = []; let on = false;
  const srv = createApi(board(), { light: { on: () => on, reading: r => readings.push(r) } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = async () => (await fetch(`${base}/api/tickets?closed=short&limit=500`)).json();
  try {
    assert.ok((await get()).every(t => !t.short), 'off: whole rows');
    assert.equal(readings.length, 0, 'off: no reading');
    on = true;
    const rows = await get();
    assert.equal(rows.filter(t => t.short).length, 11, 'on: closed tickets come short');
    assert.equal(readings.length, 1);
    assert.deepEqual([readings[0].ok, readings[0].each], [true, true]);
    await get(); assert.equal(readings.length, 1, 'the same page again: no second reading');
    await (await fetch(`${base}/api/tickets?closed=short&limit=5`)).json(); assert.equal(readings.length, 2, 'another page: its own reading');
    for (const n of [3, 4]) { await (await fetch(`${base}/api/tickets?closed=short&all=1`)).json(); assert.equal(readings.length, n, 'the whole list: each time'); }
    assert.ok(readings.every(r => r.ok));
  } finally { srv.close(); }
});

// A write that lands between the page and its reading (another process writes the same database) moves the change number, so the next
// read of the board builds a new list. The reading of a served page compares the page with the list it was cut from, never with a
// list built after it: a ticket added in between is no difference.
test('light-window: a write that lands after the page is cut is no difference in the reading', async () => {
  const db = board(), readings = [];
  const wrapped = Object.create(db); let armed = false, reads = 0;
  // The page is cut with two reads of the change number (the memo, then the list); the third is the reading's own.
  wrapped.meta = (n, v) => {
    if (armed && n === 'change' && ++reads === 3) db.upsertTicket({ id: 'Z-1', source: 't', title: 'added after the page', job: 'build', body: TEXT, rank: 1000 });
    return db.meta(n, v);
  };
  const srv = createApi(wrapped, { light: { on: () => { armed = true; return true; }, reading: r => readings.push(r) } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets?closed=short&limit=500`);
    await r.arrayBuffer();
    assert.equal(readings.length, 1);
    assert.deepEqual([readings[0].ok, readings[0].detail], [true, '0 difference(s) between the short list and a full read']);
  } finally { srv.close(); }
});

// The page bytes are kept with the context of one change. A write that lands between the list and the page cut gives the page a newer
// context than the list it was cut from; the bytes must then not be kept there, or the next read sends the old list under the new change.
test('light-window: a write between the list and the page cut leaves no old page bytes for the next read', async () => {
  const db = board(), readings = [];
  const wrapped = Object.create(db); let armed = false, reads = 0;
  wrapped.meta = (n, v) => {
    if (armed && n === 'change' && ++reads === 3) db.upsertTicket({ id: 'Z-1', source: 't', title: 'added after the list', job: 'build', body: TEXT, rank: 1000 });
    return db.meta(n, v);
  };
  const srv = createApi(wrapped, { light: { on: () => { armed = true; return true; }, reading: r => readings.push(r) } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const get = async () => (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets?closed=short&limit=500`)).json();
  try {
    await get();
    const second = await get();
    assert.ok(second.some(t => t.id === 'Z-1'), 'the next read holds the ticket written in between');
    assert.deepEqual(readings.map(r => r.ok), [true]);
  } finally { srv.close(); }
});

// The window draws a closed ticket with tickets under it, or one under none, as a card with its Done-when lines. A short row made it read each of
// them alone, so the list sends them whole: also a closed ticket in the middle of a tree, and one that gets its first ticket later.
test('closed-short-rows: a closed ticket that is a card of its own comes whole, with its lines', async () => {
  const db = board();
  db.upsertTicket({ id: 'M-1', source: 't', title: 'closed, under an outcome, with a ticket under it', job: 'review', parent: 'G-1', outcome: 'G-1', body: TEXT, intent: 'closed' });
  db.upsertTicket({ id: 'M-2', source: 't', title: 'closed, under it', job: 'build', parent: 'M-1', outcome: 'G-1', body: TEXT, intent: 'closed' });
  db.upsertTicket({ id: 'L-1', source: 't', title: 'closed, alone', job: 'build', body: TEXT, intent: 'closed' });
  const { srv, list } = await serve(db);
  try {
    const full = await list(), short = await list('&closed=short'), of = (l, id) => l.rows.find(t => t.id === id);
    for (const id of ['G-2', 'M-1', 'L-1']) assert.deepEqual(of(short, id), of(full, id), `${id} is whole`);
    assert.equal(of(short, 'G-2').lines.length, 2);
    assert.equal(of(short, 'M-2').short, true);
    db.upsertTicket({ id: 'N-1', source: 't', title: 'new', job: 'build', parent: 'M-2', outcome: 'G-1', body: TEXT });
    assert.equal(of(await list('&closed=short'), 'M-2').short, undefined, 'its first ticket makes it a card');
  } finally { srv.close(); }
});
