import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shuffle, seedOf } from '../scripts/test-order.mjs';

const files = Array.from({ length: 40 }, (_, i) => `tests/f${i}.test.mjs`);

test('the same seed gives the same order, another seed another order', () => {
  assert.deepEqual(shuffle(files, 7), shuffle(files, 7));
  assert.notDeepEqual(shuffle(files, 7), shuffle(files, 8));
});

test('a shuffle keeps every file once and leaves the list given alone', () => {
  const copy = [...files];
  const out = shuffle(files, 3);
  assert.deepEqual(files, copy);
  assert.notDeepEqual(out, files);
  assert.deepEqual([...out].sort(), [...files].sort());
});

test('OF_TEST_SEED sets the seed', () => {
  assert.equal(seedOf({ OF_TEST_SEED: '42' }), 42);
  assert.ok(Number.isInteger(seedOf({})));
});

test('package.json has the test:order script', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['test:order'], 'node scripts/test-order.mjs');
});
