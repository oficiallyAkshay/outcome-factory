// Asking whether a loose ticket is unplaced reads the board once, not once for each ticket (live, 2026-12-26: 4,000 loose tickets made
// each pass cost seconds, because each ask scanned every ticket for a child).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { board } from '../src/router.mjs';

test('unplaced reads each ticket a constant number of times, and still tells a loose ticket from one with a child', () => {
  const db = open(':memory:');
  const L = { key: 'repo', lanes: [{ id: 'x', values: ['x'], slots: 1 }, { id: 'rest', catchAll: true, slots: 1 }], pools: [] };
  let reads = 0;
  const mk = (id, extra = {}) => { const t = { id, title: id, job: 'build', repo: 'x', stage: 'ready', labels: [], blockers: [], ...extra }; return new Proxy(t, { get: (o, k) => { if (k === 'parent' || k === 'outcome') reads++; return o[k]; } }); };
  const all = [mk('head'), mk('kid', { parent: 'head' }), mk('loose')];
  for (let i = 0; i < 1000; i++) all.push(mk(`l-${i}`));
  const B = board(db, L, all);
  reads = 0;
  const answers = all.map(t => B.unplaced(t));
  assert.equal(answers[2], true, 'a loose ticket is unplaced');
  assert.equal(answers[0], false, 'a ticket with a child is placed');
  assert.ok(reads < 20 * all.length, `${reads} reads of parent and outcome for ${all.length} tickets`);
});
