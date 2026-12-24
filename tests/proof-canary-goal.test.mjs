import test from 'node:test';
import assert from 'node:assert/strict';
import { liveGoal } from '../src/proof-canary.mjs';
import { coverFaults } from '../src/proof-write.mjs';
import { doneWhenDetail } from '../src/stage.mjs';
import { planGoal } from '../src/outcomes.mjs';
import { open } from '../src/db.mjs';

// The same check POST /api/goals runs on a new outcome (src/api.mjs): every line has a typed proof or a reason.
test('the live canary files its outcome through the goal check with no fault', () => {
  const { goal } = liveGoal('acme/canary-repo', 'canary', 'OF-System', 'main', 1_700_000_000_000);
  const g = planGoal(open(), { text: goal.text, repo: null }, { repos: {} });
  const lines = doneWhenDetail(g.body).map((l, i) => ({ line: i + 1, text: l.text }));
  assert.equal(lines.length, 9);
  assert.deepEqual(coverFaults(goal.proofs, goal.reasons, lines, { machines: undefined, repos: [] }).filter(f => /no proof and no reason/.test(f)), []);
  assert.equal(goal.reasons[0].line, 9);
});
