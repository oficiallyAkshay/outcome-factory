import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { record } from '../src/window-times.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'wt-'));
const lines = f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
const row = (kind, i, extra = {}) => ({ at: i, kind, ms: i % 50, jobs: 2, ok: true, what: '/api/tickets', ...extra });
const NAMED = ['at', 'kind', 'ms', 'jobs', 'ok', 'what'];

test('window times keep the newest 20,000 reads and 5,000 saves, in order, with only the named fields', () => {
  const f = join(dir(), 'state', 'window-times.jsonl');
  const sent = [];
  for (let i = 0; i < 21_000; i++) sent.push(row('read', i));
  for (let i = 0; i < 6_000; i++) sent.push(row('save', 100_000 + i));
  for (let i = 0; i < sent.length; i += 1000) record(f, sent.slice(i, i + 1000));
  const rows = lines(f), reads = rows.filter(r => r.kind === 'read'), saves = rows.filter(r => r.kind === 'save');
  assert.equal(reads.length, 20_000); assert.equal(saves.length, 5_000);
  assert.deepEqual(reads.map(r => r.at), sent.filter(r => r.kind === 'read').slice(1000).map(r => r.at));
  assert.deepEqual(saves.map(r => r.at), sent.filter(r => r.kind === 'save').slice(1000).map(r => r.at));
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), [...NAMED].sort());
});

test('a row with an id, a title or an unknown field is left out and the good rows of its batch are kept', () => {
  const f = join(dir(), 'w.jsonl');
  record(f, [row('read', 1)]);
  for (const bad of [row('read', 2, { id: 'OSS-1' }), row('read', 2, { title: 'a title' }), row('read', 2, { text: 'x' }), row('read', 2, { what: 'OSS-5770' }), row('read', 2, { what: 'a title with words' }),
    row('nap', 2), row('read', 2, { ok: 'yes' }), row('read', 2, { ms: -1 }), row('read', 2, { jobs: 1.5 }), 'text', null])
    { const r = record(f, [row('read', 3), bad]); assert.equal(r.saved, 1); assert.equal(r.leftOut, 1); assert.equal(Object.values(r.why).reduce((a, b) => a + b, 0), 1); }
  assert.equal(lines(f).length, 12);
  assert.throws(() => record(f, []), e => e.status === 400);
});

test('a batch as the live window sends it is saved: a method, one space and a route', () => {
  const f = join(dir(), 'w.jsonl');
  const sent = ['GET tickets/{id}', 'POST /api/window-times', 'PUT statuses', 'draw-board'].map((what, i) => row('read', i, { what }));
  const r = record(f, sent);
  assert.deepEqual([r.saved, r.leftOut], [4, 0]);
  assert.deepEqual(lines(f).map(x => x.what), sent.map(x => x.what));
  const bad = ['GET  tickets', 'FETCH tickets', 'GET tickets/12345678', 'a b'].map((what, i) => row('read', 9 + i, { what }));
  assert.deepEqual(record(f, bad), { saved: 0, leftOut: 4, why: { 'what is a route pattern or a page name, never an id, a title or a text': 4 } });
});

test('a restart in the middle of a write leaves a file of valid JSON lines', () => {
  const f = join(dir(), 'w.jsonl');
  record(f, [row('poll', 1), row('poll', 2)]);
  assert.throws(() => record(f, [row('poll', 3)], { rename: () => { throw new Error('killed'); } }), /killed/);
  assert.deepEqual(lines(f).map(r => r.at), [1, 2]);
  assert.deepEqual(readdirSync(join(f, '..')), ['w.jsonl']); // no half-written copy stays
  writeFileSync(f, readFileSync(f, 'utf8') + '{"at":9,"kind":"po'); // a file torn by an older writer
  record(f, [row('poll', 4)]);
  assert.deepEqual(lines(f).map(r => r.at), [1, 2, 4]);
});

test('POST /api/window-times adds the jobs running when the sender gives none', async () => {
  const d = dir(), file = join(d, 'state', 'window-times.jsonl');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', rank: 1 });
  const srv = createApi(db, { windowTimes: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const post = rows => fetch(`${base}/api/window-times`, { method: 'POST', body: JSON.stringify({ rows }) });
    const { jobs: _j, ...bare } = row('draw', 5);
    const ok = await post([bare, row('draw', 6, { jobs: 7 })]);
    assert.equal(ok.status, 200);
    assert.deepEqual(lines(file).map(r => r.jobs), [db.runsIn('running').length, 7]);
    const part = await post([row('draw', 7, { title: 'x' }), row('draw', 8)]); assert.equal(part.status, 200); assert.deepEqual(await part.json(), { saved: 1, leftOut: 1, why: { 'a row takes only at, kind, ms, jobs, ok, what, by, why, answer, front: refused title': 1 } });
  } finally { srv.close(); }
});

test('failed reads and rows of another writer never push real rows out of the file', () => {
  const f = join(dir(), 'w.jsonl');
  const legacy = Array.from({ length: 50 }, (_, i) => JSON.stringify({ ts: i, kind: 'read', ms: 2, ok: false, jobs: 11 }));
  writeFileSync(f, legacy.join('\n') + '\n');
  record(f, [row('save', 1), row('draw', 2)]);
  const bad = Array.from({ length: 1000 }, (_, i) => row('read', 10 + i, { ms: 2, ok: false }));
  for (let i = 0; i < 5; i++) record(f, bad);
  const rows = lines(f);
  assert.equal(rows.filter(r => r.ts !== undefined).length, 0);
  assert.equal(rows.filter(r => !r.ok).length, 200);
  assert.deepEqual(rows.filter(r => r.kind === 'save' || r.kind === 'draw').map(r => r.kind), ['save', 'draw']);
});

test('a restart seen by several listeners is written once, in one batch and across batches', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'wt-')), 'w.jsonl');
  const a = row('restart', 500), b = { ...a, ms: 305110, ok: false }, c = { ...a, what: 'app' };
  assert.equal(record(f, [a, b, c]).saved, 1);
  assert.equal(record(f, [a, b]).saved, 0);
  assert.equal(record(f, [row('restart', 900)]).saved, 1);
  assert.equal(lines(f).filter(r => r.kind === 'restart').length, 2);
});

test('GET /api/window-times lists the rows of one kind at a job count, and only the misses when asked', async () => {
  const d = dir(), file = join(d, 'state', 'window-times.jsonl');
  const db = open();
  const srv = createApi(db, { windowTimes: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    record(file, [row('save', 1, { jobs: 5, ms: 200 }), row('save', 2, { jobs: 5, ms: 1500 }), row('save', 3, { jobs: 5, ok: false }), row('save', 4, { jobs: 1, ms: 9000 }), row('read', 5, { jobs: 5, ms: 9000 })]);
    const all = await (await fetch(`${base}/api/window-times?kind=save&minJobs=4`)).json();
    assert.deepEqual(all.rows.map(r => r.at), [1, 2, 3]);
    const bad = await (await fetch(`${base}/api/window-times?kind=save&minJobs=4&misses=1000`)).json();
    assert.deepEqual(bad.rows.map(r => r.at), [2, 3]);
    assert.equal((await fetch(`${base}/api/window-times?kind=nope`)).status, 400);
  } finally { srv.close(); }
});
