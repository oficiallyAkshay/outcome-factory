// The table of the load test (tests/fixtures/load-board.mjs): a route with few reads is not slow for one stalled read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { table } from './fixtures/load-board.mjs';

const rows = (route, times) => times.map(ms => [route, 0, ms]);

test('one slow read among 4 is no slow route; two slow reads are', () => {
  const one = table(rows('GET /api/stats', [14, 15, 16, 177]), 30).rows[0];
  assert.equal(one.slow, false);
  assert.equal(one.longest, 177);
  assert.equal(table(rows('GET /api/stats', [14, 15, 160, 177]), 30).rows[0].slow, true);
});

test('a route of 100 reads is slow when its slowest 1 in 100 is over the limit', () => {
  const t = Array.from({ length: 100 }, (_, i) => (i >= 98 ? 300 : 10));
  assert.equal(table(rows('GET /api/version', t), 30).rows[0].slow, true);
  assert.equal(table(rows('GET /api/version', [...t.slice(0, 99), 10].map((x, i) => (i === 99 ? 300 : 10))), 30).rows[0].slow, false);
});
