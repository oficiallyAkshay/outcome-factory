import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, DEFAULT_LIMITS, resolvePolicy } from '../src/policy.mjs';
import * as outcomes from '../src/outcomes.mjs';

test('policy defaults live once: DEFAULT_POLICY is the resolved DEFAULT_LIMITS', () => {
  assert.deepEqual({ ...DEFAULT_POLICY }, { ...resolvePolicy(DEFAULT_LIMITS) });
  assert.equal(outcomes.REVIEW_ROUNDS, DEFAULT_POLICY.reviewRounds);
});
