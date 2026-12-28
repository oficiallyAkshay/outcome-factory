// The withdrawn alarm counts only the stops that make the engine start work again and again: heat and order, never a hold or a hand-off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { churned } from '../src/stage.mjs';

const run = by => ({ end_reason: 'withdrawn', withdrawn_by: by });

test('only heat and order are churn; holds, hand-offs and unknown causes are not', () => {
  const runs = [...Array(40).fill('waits'), 'moved', 'fix', 'pause', 'person', 'blocker', 'outcome', 'question', 'sign', 'kids', 'norepo', 'age', null, 'heat', 'order'].map(run);
  assert.equal(churned(runs).length, 2);
  assert.equal(churned([{ end_reason: 'done', withdrawn_by: 'heat' }, run('order')]).length, 1);
});

test('a stop older than the window is not counted; a run still stopping is', () => {
  const at = ended => ({ ...run('heat'), ended });
  assert.equal(churned([at(100), at(2000), at(null), { ...run('order') }], 1000).length, 3);
});
