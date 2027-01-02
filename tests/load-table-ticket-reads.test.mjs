// The table of the load test (tests/fixtures/load-board.mjs): a read of one ticket shares its thread with the list builds, so on a
// loaded runner two of its reads can pass 100 ms; it is held to the 5 loops of the yardstick, as a tiny read is, not to the 100 ms of the lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { table } from './fixtures/load-board.mjs';

const many = (route, slow, ms = 120) => Array.from({ length: 110 }, (_, i) => [route, 0, i >= 110 - slow ? ms : 5]);

test('three reads of one ticket at 120 ms are no slow route, and three list reads at 120 ms still are', () => {
  for (const route of ['GET /api/tickets/:id', 'GET /api/tickets/:id (cold)']) assert.equal(table(many(route, 3), 30).rows[0].slow, false, route);
  assert.equal(table(many('GET /api/stats', 3), 30).rows[0].slow, true);
});

test('a read of one ticket over 5 loops in 3 of 110 reads is still slow', () => {
  assert.equal(table(many('GET /api/tickets/:id', 3, 200), 30).rows[0].slow, true);
});
