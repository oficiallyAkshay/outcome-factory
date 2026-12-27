// One reader of a stored JSON value: a corrupt value gives the fallback in every reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { kvJson } from '../src/kv-json.mjs';
import { reasonsOf } from '../src/proof-write.mjs';
import { repoNames } from '../src/proof-schedule.mjs';
import { offRepos } from '../src/main-red.mjs';
import { messagesCount } from '../src/owner-alerts.mjs';

test('kvJson gives the value, or the fallback when missing, null or corrupt', () => {
  const db = open(':memory:');
  assert.deepEqual(kvJson(db, 'a', [1]), [1]);
  db.kv('a', '{"x":2}');
  assert.deepEqual(kvJson(db, 'a', null), { x: 2 });
  db.kv('a', 'null');
  assert.deepEqual(kvJson(db, 'a', []), []);
  db.kv('a', '{not json');
  assert.deepEqual(kvJson(db, 'a', {}), {});
  assert.equal(kvJson(db, 'a'), null);
});

test('proof-write, proof-schedule and main-red readers return their fallback on a corrupt value', () => {
  const db = open(':memory:');
  db.kv('lineReasons:out-1', '{broken');
  assert.deepEqual([...reasonsOf(db, 'out-1')], []);
  db.kv('proofRepos', '{broken');
  assert.deepEqual(repoNames(db), {});
  db.kv('mainred:off', 'oops');
  assert.deepEqual(offRepos(db), []);
});
