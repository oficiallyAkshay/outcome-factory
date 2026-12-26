// An agent that says its step still cannot finish, or that no code or test can fix it, gives a verdict: no retries that cannot change it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isVerdict } from '../src/step-fails.mjs';

test('plain statements that the step cannot finish are verdicts', () => {
  assert.ok(isVerdict({ reason: 'The step still cannot finish: the folder it needs is not on main.' }));
  assert.ok(isVerdict({ reason: 'No scores are left, and no code or test can fix that.' }));
  assert.ok(isVerdict({ reason: 'x', suggestion: 'Nothing can be done from this repository.' }) === false);
  assert.ok(!isVerdict({ reason: 'A test failed on the second case.' }));
});
