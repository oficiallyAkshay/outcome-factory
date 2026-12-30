// A kept sum is recent for 1 s after it landed plus the time its own work took: a sum that takes 2 s to work out (stats, cells, questions
// and runs of the live board at 8 jobs) used to be too old the moment it landed, so every read waited for a new sum and went to the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recentSum, STALE_MS } from '../src/kept-sum.mjs';

const sum = (at, done, change = 10) => ({ at, done, headers: { 'x-change': String(change) } });

test('a sum that took 2 s and landed 500 ms ago is recent', () => {
  assert.equal(recentSum(sum(0, 2000), { now: 2500 }), true);
});

test('a sum that took 2 s is still recent 2.9 s after it landed, and not 3.1 s after', () => {
  assert.equal(recentSum(sum(0, 2000), { now: 2000 + 2000 + STALE_MS - 100 }), true);
  assert.equal(recentSum(sum(0, 2000), { now: 2000 + 2000 + STALE_MS + 100 }), false);
});

test('an instant sum is recent for STALE_MS after it landed only', () => {
  assert.equal(recentSum(sum(50, 50), { now: 50 + STALE_MS }), true);
  assert.equal(recentSum(sum(50, 50), { now: 50 + STALE_MS + 1 }), false);
});

test('a sum older than the newest save, or no sum, is never recent', () => {
  assert.equal(recentSum(sum(0, 20, 9), { now: 100, saved: 10 }), false);
  assert.equal(recentSum(sum(0, 20, 10), { now: 100, saved: 10 }), true);
  assert.equal(recentSum(undefined, { now: 100 }), false);
});
