import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { open as openDb } from '../src/db.mjs';

test('kvJson reads null for nothing stored and for bad text, and round-trips a value', () => {
  const db = openDb(':memory:');
  assert.equal(db.kvJson('homeless'), null);
  db.kv('homeless', '{not json');
  assert.equal(db.kvJson('homeless'), null);
  db.kvJson('homeless', { a: [1, 2] });
  assert.deepEqual(db.kvJson('homeless'), { a: [1, 2] });
  assert.equal(db.kv('homeless'), '{"a":[1,2]}');
});

test('no source file parses intake text by hand', () => {
  const out = spawnSync('git', ['grep', '-n', '-E', 'JSON\\.parse\\((db|api)\\.kv\\(', '--', 'src', 'adapters'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(out, '');
});
