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
const NAMED = ['at', 'ts', 'kind', 'ms', 'jobs', 'ok', 'what'];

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

test('a row with an id, a title or an unknown field is refused and nothing of its batch is kept', () => {
  const f = join(dir(), 'w.jsonl');
  record(f, [row('read', 1)]);
  for (const bad of [row('read', 2, { id: 'OSS-1' }), row('read', 2, { title: 'a title' }), row('read', 2, { text: 'x' }), row('read', 2, { what: 'OSS-5770' }), row('read', 2, { what: 'a title with words' }),
    row('nap', 2), row('read', 2, { ok: 'yes' }), row('read', 2, { ms: -1 }), row('read', 2, { jobs: 1.5 }), 'text', null])
    assert.throws(() => record(f, [row('read', 3), bad]), e => e.status === 400);
  assert.equal(lines(f).length, 1);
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
    assert.equal((await post([row('draw', 7, { title: 'x' })])).status, 400);
  } finally { srv.close(); }
});

test('a save row with ts is kept as the proof reads it: kind, ms, ok, jobs and ts', () => {
  const f = join(dir(), 'w.jsonl');
  record(f, [{ ts: 1_700_000_000_000, kind: 'save', ms: 42, ok: false, jobs: 3, what: '/api/tickets/:id' }]);
  const [r] = lines(f);
  assert.equal(r.kind, 'save'); assert.equal(r.ts, 1_700_000_000_000); assert.equal(r.at, r.ts);
  assert.deepEqual([r.ms, r.ok, r.jobs], [42, false, 3]);
});

test('the save row of the proof, with no what, is kept and a refused save writes ok false', () => {
  const f = join(dir(), 'w.jsonl');
  record(f, [{ kind: 'save', ms: 12, ok: false, jobs: 2, ts: 1_700_000_000_000 }]);
  const [r] = lines(f);
  assert.deepEqual([r.kind, r.ms, r.ok, r.jobs, r.ts], ['save', 12, false, 2, 1_700_000_000_000]);
  assert.equal('what' in r, false);
});

test('the file keeps taking rows after 3,000 and keeps the newest saves', () => {
  const f = join(dir(), 'w.jsonl');
  for (let i = 0; i < 3; i++) record(f, Array.from({ length: 1000 }, (_, j) => ({ kind: 'read', ms: 1, ok: true, ts: 1 + i * 1000 + j, what: '/api/x' })));
  record(f, [{ kind: 'save', ms: 9, ok: true, jobs: 0, ts: 99_999 }]);
  const rows = lines(f);
  assert.equal(rows.length, 3001);
  assert.equal(rows.at(-1).kind, 'save');
});
