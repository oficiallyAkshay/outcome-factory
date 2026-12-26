// A loose ticket's children are read from one set made once, not by a scan of the whole board for each ticket
// (live, 2026-12-26: a board of thousands of tickets kept the engine at 76 percent of one core while runs waited for a slot).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { board } from '../src/router.mjs';

const L = { key: 'repo', lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 2 }], pools: [] };

test('unplaced reads each ticket a bounded number of times, however many loose tickets the board holds', () => {
  const reads = { n: 0 };
  const N = 2000;
  const all = Array.from({ length: N }, (_, i) => ({
    id: `t-${i}`, repo: 'x', job: 'build', labels: [], blockers: [], stage: 'ready',
    get parent() { reads.n++; return null; },
    get outcome() { reads.n++; return undefined; },
  }));
  all.push({ id: 'kid', repo: 'x', job: 'build', labels: [], blockers: [], stage: 'ready', parent: 't-0' });
  const B = board({ outcomes: () => [] }, L, all);
  for (const t of all) B.unplaced(t);
  assert.ok(reads.n < 40 * N, `${reads.n} reads for ${N} loose tickets`);
  assert.equal(B.unplaced(all[0]), false, 'a ticket with a child is not loose');
  assert.equal(B.unplaced(all[1]), true, 'a loose ticket with no child is unplaced');
});
