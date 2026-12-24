// The withdrawn alarm counts only the stops that make the engine start work again and again, never a deliberate hand-off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { churned } from '../src/stage.mjs';

const run = by => ({ end_reason: 'withdrawn', withdrawn_by: by });

test('hand-offs (waits, moved, fix, pause) are not churn; heat, order and holds are', () => {
  const runs = [...Array(40).fill('waits'), 'moved', 'fix', 'pause', 'person', 'heat', 'order', 'sign', 'kids'].map(run);
  assert.equal(churned(runs).length, 4);
  assert.equal(churned([{ end_reason: 'done', withdrawn_by: 'heat' }, run(null)]).length, 1);
});
