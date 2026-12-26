// A pass asks which runs hold a cell many times; the place rows are scanned once until a table they read is written
// (live, 2026-12-26: the cell reads held a fifth of the engine's time while runs waited for a slot).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { cells } from '../src/place.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };

test('cells scans the place rows once for many asks, and again after a run starts', () => {
  const db = open(':memory:');
  const scans = { n: 0 }, was = db.kvKeys;
  db.kvKeys = p => { scans.n++; return was(p); };
  const start = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'x' }); db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60000, runbook: build }); };
  start('a');
  const first = cells(db);
  const after = scans.n;
  for (let i = 0; i < 50; i++) cells(db);
  assert.equal(scans.n, after, 'no scan on a repeated ask');
  first['local'].push({ id: 'junk' });
  assert.equal(cells(db)['local'].some(r => r.id === 'junk'), false, 'a caller cannot change the kept answer');
  start('b');
  assert.equal(cells(db)['local'].length, 2, 'a new run is counted');
  assert.ok(scans.n > after);
});
