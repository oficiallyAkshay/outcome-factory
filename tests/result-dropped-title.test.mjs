// A design audit dropped findings with a "title" and a "reason" and no "key": the shape check read "$.dropped[0].key: missing" after
// every resend, though the engine reads a dropped entry by its key or its title (src/end-checks.mjs auditRanked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';
import { validate } from '../src/schema.mjs';

const line = dropped => `RESULT: ${JSON.stringify({ status: 'done', result: 'audited', findings: [], dropped })}`;

test('a dropped finding with a title and a reason is a valid shape', () => {
  const got = parseResult(line([{ title: 'Old spacing', reason: 'not seen' }, { title: 'Thin rule', reason: 'same as above' }]));
  assert.equal(got.status, 'done');
  assert.equal(got.dropped.length, 2);
});

test('a dropped finding with a key still passes, and one with neither or no reason fails', () => {
  assert.equal(parseResult(line([{ key: 'old-spacing', reason: 'x' }])).status, 'done');
  assert.deepEqual(validate("result", { status: 'done', result: 'r', dropped: [{ reason: 'x' }] }).length > 0, true);
  assert.deepEqual(validate("result", { status: 'done', result: 'r', dropped: [{ key: 'k' }] }).length > 0, true);
});
