// A press of Open page is checked and recorded, and `questions check presses` counts the ones that loaded (docs/reference/questions.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, openReader } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { keepPage } from '../src/pages.mjs';
import { ask } from '../src/questions.mjs';
import { pressCount, pressReport, pressesOf } from '../src/page-press.mjs';
import { PLANTED_TICKET, plantedPress } from '../src/page-planted.mjs';

const CH = [{ label: 'Yes', description: 'Ship it as shown.' }, { label: 'No', description: 'Make it again.' }];
function world() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Design', job: 'build', intent: 'open' });
  const dir = mkdtempSync(join(tmpdir(), 'of-press-t-'));
  mkdirSync(join(dir, 'site'));
  writeFileSync(join(dir, 'site/index.html'), '<title>Hello</title>');
  const { page } = keepPage(db, dir, { path: 'site/index.html', title: 'Hello' });
  ask(db, 'A', { text: 'Judge the page?', choices: CH, suggestion: 'Yes', evidence: ['x'], page, need: { kind: 'parked', tickets: ['A'] } });
  return { db, page };
}
const call = (port, method, path, body) => new Promise((ok, no) => {
  const r = request({ host: '127.0.0.1', port, path, method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' } }, res => { const b = []; res.on('data', c => b.push(c)); res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(Buffer.concat(b).toString() || 'null') })); });
  r.on('error', no); r.end(JSON.stringify(body ?? {}));
});
const serve = async (db, opts = {}) => { const srv = createApi(db, { token: 't', ...opts }).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); return { srv, port: srv.address().port }; };

test('the press route answers ok with the address for a kept page and a reason for a removed one', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    const ok = await call(port, 'POST', '/api/questions/A/1/press', { place: 'needs' });
    assert.equal(ok.body.ok, true);
    assert.match(ok.body.url, /^http:\/\/a-hello\.page\.localhost:\d+\/site\/index\.html$/);
    const gone = await call(port, 'POST', '/api/questions/A/9/press', { place: 'graph' });
    assert.deepEqual([gone.body.ok, gone.body.reason], [false, 'The page was removed, so it cannot open.']);
    assert.equal(pressesOf(db).length, 2);
    const end = await call(port, 'POST', `/api/presses/${ok.body.press}/end`, { result: 'loaded', title: 'Hello', url: ok.body.url });
    assert.equal(end.body.result, 'loaded');
    assert.equal((await call(port, 'POST', '/api/presses/99/end', { result: 'failed' })).status, 404);
    assert.equal((await call(port, 'POST', `/api/presses/${gone.body.press}/end`, { result: 'bogus' })).status, 400);
  } finally { srv.close(); }
});

import { startPress } from '../src/page-press.mjs';
test('a page server that is down is started and waited for, and a server that never starts gives one plain reason', async () => {
  const { db } = world();
  let up = false, started = 0;
  const probe = async () => (up ? { ok: true, status: 200 } : { ok: false });
  const a = await startPress(db, { ticket: 'A', round: 1, place: 'needs', port: 1, up: probe, startServer: async () => { started++; up = true; }, sleep: async () => {} });
  assert.deepEqual([a.ok, started, pressesOf(db)[0].stoppedServer], [true, 1, true]);
  let t = 0;
  const b = await startPress(db, { ticket: 'A', round: 1, port: 1, up: async () => ({ ok: false }), startServer: async () => {}, now: () => (t += 4000), sleep: async () => {} });
  assert.deepEqual([b.ok, b.reason], [false, 'The page server did not start, so the page cannot open.']);
  const c = await startPress(db, { ticket: 'A', round: 1, port: 1, stopping: () => true });
  assert.equal(c.reason, 'The engine is stopping, so the page cannot open.');
});

// --- the count -------------------------------------------------------------
let n = 0;
const rec = (db, o) => { n++; const p = { n, ticket: 'A', round: 1, place: null, planted: false, started: n * 100_000, stoppedServer: false, answer: 'ok', title: 'Hello', url: 'u', ended: n * 100_000 + 500, ms: 500, result: 'loaded', ...o }; db.kv(`press:${String(n).padStart(9, '0')}`, JSON.stringify(p)); };
const base = db => { n = 0; rec(db, { stoppedServer: true, ms: 2000 }); for (const place of ['needs', 'graph', 'sheet']) rec(db, { planted: true, place }); };
const NOW = 1e9;

test('the count stays 0 until a stopped-server press and a planted press from each place are recorded', () => {
  const db = open(':memory:'); n = 0;
  rec(db, {}); rec(db, {});
  assert.equal(pressCount(db, NOW), 0);
  for (const place of ['needs', 'graph']) rec(db, { planted: true, place });
  rec(db, { stoppedServer: true });
  assert.equal(pressCount(db, NOW), 0); // the sheet is missing
  rec(db, { planted: true, place: 'sheet' });
  assert.equal(pressCount(db, NOW), 6);
});
test('a failed press resets the count and later loaded presses count again', () => {
  const db = open(':memory:'); base(db);
  assert.equal(pressCount(db, NOW), 4);
  rec(db, { result: 'failed' });
  assert.equal(pressCount(db, NOW), 0);
  rec(db, {}); rec(db, {});
  assert.equal(pressCount(db, NOW), 2);
});
test('a start record with no end after 15 seconds resets the count; a younger one does not', () => {
  const db = open(':memory:'); base(db);
  rec(db, { ended: undefined, ms: undefined, result: undefined, started: NOW - 20_000 });
  assert.equal(pressCount(db, NOW), 0);
  const db2 = open(':memory:'); base(db2);
  rec(db2, { ended: undefined, ms: undefined, result: undefined, started: NOW - 5000 });
  assert.equal(pressCount(db2, NOW), 4);
});
test('a false reason resets the count and a true reason does not', () => {
  const db = open(':memory:'); base(db);
  rec(db, { result: 'reason', trueReason: true, answer: 'removed' });
  assert.equal(pressCount(db, NOW), 4);
  rec(db, { result: 'reason', trueReason: false });
  assert.equal(pressCount(db, NOW), 0);
});
test('a slow press adds nothing, but a slow press with the page server stopped counts within 10 seconds', () => {
  const db = open(':memory:'); base(db);
  rec(db, { ms: 3500 });
  assert.equal(pressCount(db, NOW), 4);
  rec(db, { stoppedServer: true, ms: 9000 });
  assert.equal(pressCount(db, NOW), 5);
  rec(db, { stoppedServer: true, ms: 11_000 });
  assert.equal(pressCount(db, NOW), 5);
});
test('an end whose tab shows another title or address is a failed press', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    const r = await call(port, 'POST', '/api/questions/A/1/press', {});
    const e = await call(port, 'POST', `/api/presses/${r.body.press}/end`, { result: 'loaded', title: 'Not found', url: r.body.url });
    assert.equal(e.body.result, 'failed');
  } finally { srv.close(); }
});

test('the planted press works on its own ticket and never writes on a real question', async () => {
  const { db } = world();
  const before = JSON.stringify(db.entries('A'));
  const seen = [];
  const r = await plantedPress(db, { drive: async a => { seen.push(a); }, stopServer: async () => {} });
  assert.deepEqual([seen[0].ticket, seen[0].place], [PLANTED_TICKET, 'needs']);
  assert.equal(r.stopped, true);
  assert.equal(JSON.stringify(db.entries('A')), before);
  assert.equal(db.openQuestion('A').round, 1);
  assert.equal(db.openQuestion(PLANTED_TICKET).body.page.title, 'Press test page');
  // a drive that fails is a failed planted press, so it shows
  await plantedPress(db, { drive: async () => { throw new Error('no card'); }, stopServer: async () => {} });
  const last = pressesOf(db).at(-1);
  assert.deepEqual([last.planted, last.result, last.place], [true, 'failed', 'needs']);
  assert.equal(db.openQuestion('A').round, 1);
});

// --- the routes the app calls ----------------------------------------------
test('the press the app makes (tickets/<id>/page/press and its end) leaves a start record and an end record', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    const s = await call(port, 'POST', '/api/tickets/A/page/press', { round: 1, url: 'x' });
    assert.equal(s.status, 200, 'the engine has the route the app calls'); // it answered 404 before: the app then opened a plain link and recorded nothing
    assert.equal(s.body.ok, true);
    const e = await call(port, 'POST', '/api/tickets/A/page/press/end', { press: s.body.press, loaded: true });
    assert.equal(e.body.result, 'failed'); // the app opened another address than the recorded one
    const s2 = await call(port, 'POST', '/api/tickets/A/page/press', { round: 1, url: s.body.url });
    const e2 = await call(port, 'POST', '/api/tickets/A/page/press/end', { press: s2.body.press, loaded: true });
    assert.equal(e2.body.result, 'loaded');
    const gone = await call(port, 'POST', '/api/tickets/A/page/press', { round: 9, url: 'x' });
    assert.equal(gone.body.ok, false);
    assert.deepEqual(pressesOf(db).slice(-1).map(p => [p.result, p.trueReason]), [['reason', true]]); // a reason has no end call, so it is ended at once
    assert.equal(pressesOf(db).every(p => p.ended), true);
  } finally { srv.close(); }
});
test('a planted press made by the app is placed by the place the planted press is driving', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    await plantedPress(db, { drive: async () => {} });
    const s = await call(port, 'POST', `/api/tickets/${PLANTED_TICKET}/page/press`, { round: db.openQuestion(PLANTED_TICKET).round, url: 'x' });
    const p = pressesOf(db).find(x => x.n === s.body.press);
    assert.deepEqual([p.planted, p.place], [true, 'needs']);
  } finally { srv.close(); }
});
test('--why lists the newest presses with the reason each counted, added nothing or reset', () => {
  const db = open(':memory:'); base(db);
  rec(db, { result: 'failed' }); rec(db, {}); rec(db, { ms: 3500 });
  const r = pressReport(db, NOW);
  assert.equal(r.count, 1);
  assert.match(r.rows[0], /nothing: loaded in 3500 ms, over 3000 ms/);
  assert.match(r.rows[1], /counted: loaded in 500 ms/);
  assert.match(r.rows[2], /reset: failed/);
  const empty = pressReport(open(':memory:'), NOW);
  assert.deepEqual([empty.count, empty.rows.length, empty.missing.length], [0, 0, 1]);
});

test('the end record holds the tab title, the tab address, the recorded address and the time taken', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    const s = await call(port, 'POST', '/api/tickets/A/page/press', { round: 1, url: 'x' });
    await call(port, 'POST', '/api/tickets/A/page/press/end', { press: s.body.press, loaded: true, title: 'Other', tabUrl: 'http://elsewhere/' });
    const p = pressesOf(db).find(x => x.n === s.body.press);
    assert.deepEqual([p.result, p.tabTitle, p.tabUrl, p.recordedUrl === s.body.url, typeof p.ms], ['failed', 'Other', 'http://elsewhere/', true, 'number']);
  } finally { srv.close(); }
});

test('presses read through the read-only store the check opens, which has no key helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-press-r-'));
  const file = join(dir, 'w.db');
  const db = open(file);
  db.kvJson('press:000000002', { n: 2, started: 2, ended: 3, result: 'loaded', ms: 1 });
  db.kvJson('press:000000001', { n: 1, started: 1, ended: 2, result: 'loaded', ms: 1 });
  db.close();
  const reader = openReader(file, 5000);
  try {
    assert.deepEqual(pressesOf(reader).map(p => p.n), [1, 2]);
    assert.equal(pressReport(reader, 10).rows.length, 2);
  } finally { reader.close(); }
});

test('a press is confirmed within answerMs when the engine answers its own probe late, and a refused probe still gives its reason', async () => {
  const { db } = world();
  const { startPress } = await import('../src/page-press.mjs');
  const t0 = performance.now();
  const late = await startPress(db, { ticket: 'A', round: 1, port: 1, up: () => new Promise(() => {}), answerMs: 50 });
  assert.equal(late.ok, true);
  assert.ok(performance.now() - t0 < 500, 'the press was confirmed without waiting for the probe');
  const refused = await startPress(db, { ticket: 'A', round: 1, port: 1, up: async () => ({ ok: false, status: 404 }), answerMs: 50 });
  assert.deepEqual([refused.ok, refused.reason], [false, 'The page was removed, so it cannot open.']);
});

// --- the command reads the press records whatever shape the lanes of the config have ------------------------------------------------
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nextPlace, stopFirst } from '../src/page-planted.mjs';

test('questions check presses prints a number from the store even when the config holds a lane in another shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-press-c-'));
  const db = open(join(dir, 'w.db'));
  db.kvJson('press:000000001', { n: 1, started: 1, ended: 2, result: 'loaded', ms: 1 });
  db.close();
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ db: 'w.db', lanes: [{ id: 'x', max: 2 }] }));
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [bin, 'questions', 'check', 'presses', '--config', 'c.json'], { cwd: dir, encoding: 'utf8' });
  assert.deepEqual([r.status, r.stderr, /^\d+\n$/.test(r.stdout)], [0, '', true]);
});

test('the planted press goes by turns on the Needs page, the graph and the answer sheet, and stops the server once a day', () => {
  const { db } = world();
  const t0 = 1_000_000_000_000, seen = [];
  for (let i = 0; i < 6; i++) {
    const place = nextPlace(db);
    seen.push(place);
    db.kvJson(`press:${String(i + 1).padStart(9, '0')}`, { n: i + 1, planted: true, place, started: t0 + i * 3_600_000, ended: t0 + i * 3_600_000 + 1, result: 'loaded', ms: 1, stoppedServer: i === 0 });
  }
  assert.deepEqual(seen, ['needs', 'graph', 'sheet', 'needs', 'graph', 'sheet']);
  assert.equal(stopFirst(db, t0 + 5 * 3_600_000), false, 'one stopped-server press a day');
  assert.equal(stopFirst(db, t0 + 25 * 3_600_000), true, 'and again the next day');
});

test('a press made after the engine stopped the page server counts as a stopped-server press even when the server is back by the probe', async () => {
  const { db } = world();
  const a = await startPress(db, { ticket: 'A', round: 1, place: 'needs', planted: true, stoppedFirst: true, port: 1, up: async () => ({ ok: true, status: 200 }), sleep: async () => {} });
  assert.equal(a.ok, true);
  assert.equal(pressesOf(db)[0].stoppedServer, true);
  const seen = [], w = world().db;
  await plantedPress(w, { drive: async () => {}, stopServer: async () => {}, pressStopped: async a => { seen.push(a.stoppedFirst); } });
  assert.deepEqual(seen, [true]);
});

test('GET /api/presses gives the count, the missing cases and the rows of the live press records', async () => {
  const { db } = world();
  const { srv, port } = await serve(db);
  try {
    const none = await call(port, 'GET', '/api/presses');
    assert.equal(none.status, 200);
    assert.equal(none.body.count, 0);
    assert.match(none.body.missing[0], /no press is recorded/);
    await call(port, 'POST', '/api/questions/A/1/press', { place: 'needs' });
    const one = await call(port, 'GET', '/api/presses');
    assert.equal(one.body.rows.length, 1);
    assert.deepEqual(one.body, JSON.parse(JSON.stringify(pressReport(db))));
  } finally { srv.close(); }
});
