import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAP_BYTES, open, plainRows } from '../src/db.mjs';

test('a SELECT gives plain objects from get, all and iterate, the same values as before', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE t (a, "odd ""name'\\", c); INSERT INTO t VALUES (1, 'x', NULL), (2, 'y', x'01')`);
  const sql = 'SELECT *, a AS c FROM t WHERE a >= ? ORDER BY a', raw = db.prepare(sql), p = plainRows(db.prepare(sql));
  const want = raw.all(1).map(r => ({ ...r }));
  assert.deepEqual(p.all(1), want);
  assert.deepEqual(p.get(2), want[1]);
  assert.deepEqual([...p.iterate(1)], want);
  assert.equal(p.get(9), undefined);
  assert.deepEqual(p.all(9), []);
  assert.equal(Object.getPrototypeOf(p.get(1)), Object.prototype);
  db.close();
});

test('a table that gets a column later still gives every column', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (a); INSERT INTO t VALUES (1)');
  const p = plainRows(db.prepare('SELECT * FROM t'));
  assert.deepEqual(p.get(), { a: 1 });
  db.exec('ALTER TABLE t ADD COLUMN b DEFAULT 5');
  assert.deepEqual(p.get(), { a: 1, b: 5 });
  db.close();
});

test('serve reads the file as mapped memory and still sees what another process writes; a job maps nothing', () => {
  assert.ok(MAP_BYTES(false) > 0 && MAP_BYTES(true) === 0);
  const dir = mkdtempSync(join(tmpdir(), 'of-map-')), path = join(dir, 'work.db');
  try {
    const db = open(path), other = open(path, { job: true });
    other.addEvent({ key: 'k', source: 'engine', type: 'note', ticket: null, payload: { n: 1 } });
    assert.deepEqual(db.event('k').payload, { n: 1 });
    other.close(); db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
