import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { landStale, readiness } from '../src/stale-prs.mjs';

const H = 3600_000, NOW = 100 * H;
const GREEN = { state: 'open', checks: { failing: [], pending: [] } };

test('a green draft and a green rule-blocked pull request get no merge call and no finding', async () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2']) db.upsertTicket({ id, source: 'tracker', job: 'build', intent: 'open' });
  const reads = { 1: { ...GREEN, head: 'aaa', refused: 'draft' }, 2: { ...GREEN, head: 'bbb', refused: 'blocked by a branch rule' } };
  const merged = [];
  const hub = { async openPrsAged() { return [1, 2].map(n => ({ number: n, head: `of/T-${n}`, created: NOW - 2 * H })); }, async pr(n) { return reads[n]; }, async mergePr(n) { merged.push(n); } };
  await landStale(db, [hub], { now: () => NOW });
  assert.deepEqual(merged, []);
  assert.deepEqual(db.entries('T-1', 'finding'), []);
  assert.deepEqual(db.entries('T-2', 'finding'), []);
  assert.deepEqual(db.pendingEvents(), []);
});

test('readiness: a refused pull request is no answer, a plain green one is clean', () => {
  assert.equal(readiness({ ...GREEN, refused: 'draft' }), null);
  assert.equal(readiness(GREEN), 'clean');
});
