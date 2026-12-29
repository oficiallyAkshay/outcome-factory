// The run list is read page by page by every open window and the menu bar, about six pages a second on a live board. Each page is
// read in the order of an index, never by a sort of every run (live 2026-12-24: 13,300 runs, 21 to 41 ms a page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { listReads } from '../src/proof-schedule.mjs';

const PLAN = 'EXPLAIN QUERY PLAN SELECT * FROM runs ORDER BY started DESC, id LIMIT 200 OFFSET 400';
const planOf = raw => raw.prepare(PLAN).all().map(r => r.detail).join('; ');

test('run-list-index: a page of the run list sorts nothing, and its order is newest first, then by id', () => {
  const clock = { now: 1000 }, db = open(':memory:', { now: () => clock.now });
  for (let i = 0; i < 12; i++) {
    clock.now = 1000 + Math.floor(i / 3); // three runs share each start time
    db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
    db.startRun({ id: `T-${i}#1`, ticket: `T-${i}`, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  }
  assert.doesNotMatch(planOf(db.raw), /TEMP B-TREE/);
  const all = db.raw.prepare('SELECT id, started FROM runs').all().sort((a, b) => b.started - a.started || (a.id < b.id ? -1 : 1)).map(r => r.id);
  const pages = [0, 5, 10].flatMap(offset => db.page('runs', { limit: 5, offset }).rows.map(r => r.id));
  assert.deepEqual(pages, all);
});

test('run-list-index: a database an older engine made gets the index when it opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-list-')), file = join(dir, 'work.db');
  try {
    open(file).close?.();
    const old = new DatabaseSync(file); old.exec('DROP INDEX runs_newest'); assert.match(planOf(old), /TEMP B-TREE/); old.close();
    const db = open(file);
    assert.doesNotMatch(planOf(db.raw), /TEMP B-TREE/);
    db.close?.();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('run-list-index: the list reader gives each ticket its own ended runs and reads them once', () => {
  let reads = 0;
  const rows = [{ id: 'a', ticket: 'A' }, { id: 'b', ticket: 'B' }, { id: 'c', ticket: 'A' }];
  const r = listReads({ endedRunMarks: () => (reads++, rows), kvPrefixed: () => new Map([['proofwhy:open:x', 'F-1']]), kv: () => null, now: () => 0 }, [], new Map());
  assert.deepEqual(r.runsOf('A').map(x => x.id), ['a', 'c']);
  assert.deepEqual(r.runsOf('none'), []);
  assert.equal(reads, 1);
  assert.deepEqual([...r.kvPrefixed('proofwhy:open:')], [['proofwhy:open:x', 'F-1']]);
});

test('run-list-index: the queries page really runs sort nothing, a running run behind 600 newer ones is first, and each run is read once', () => {
  const clock = { now: 1000 }, db = open(':memory:', { now: () => clock.now }), seen = [];
  const prepare = db.raw.prepare.bind(db.raw);
  db.raw.prepare = sql => { seen.push(sql); return prepare(sql); };
  db.upsertTicket({ id: 'OLD', source: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'OLD#1', ticket: 'OLD', job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  for (let i = 0; i < 600; i++) {
    clock.now = 2000 + i;
    db.raw.prepare(`INSERT INTO runs (id, ticket, job, state, started, ended) VALUES (?, 'OLD', 'build', 'done', ?, ?)`).run(`D${i}`, clock.now, clock.now);
  }
  seen.length = 0;
  const first = db.page('runs', { limit: 500, offset: 0 });
  assert.equal(first.rows.length, 500);
  assert.equal(first.rows[0].id, 'OLD#1');
  assert.equal(first.rows[1].id, 'D599');
  assert.equal(first.total, 601);
  for (const sql of seen.filter(q => /FROM runs/.test(q) && !/count\(/.test(q))) {
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes('?') ? [10, 0] : [])).map(r => r.detail).join('; ');
    // a sort is fine only over the few rows an index search on the state picks, never over a scan of the table
    if (/TEMP B-TREE/.test(plan)) assert.match(plan, /SEARCH runs USING INDEX runs_state \(state=\?\)/, sql);
    assert.doesNotMatch(plan, /SCAN runs.*TEMP B-TREE|SCAN runs.*USE TEMP/, sql);
  }
  const ids = [0, 200, 400, 600].flatMap(offset => db.page('runs', { limit: 200, offset }).rows.map(r => r.id));
  assert.equal(ids.length, 601);
  assert.equal(new Set(ids).size, 601);
});
