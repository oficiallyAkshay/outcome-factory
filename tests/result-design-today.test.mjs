// design.today given as one text was a shape fault after every resend ("$.design.today: expected array, got string").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('design.today given as a text is read as no saved screens', () => {
  const got = parseResult('RESULT: {"status":"done","result":"brief","design":{"path":"change","today":"the account page, saved"}}');
  assert.equal(got.status, 'done');
  assert.deepEqual(got.design.today, []);
});

test('design.today given as one object is a list of one, and texts in the list are dropped', () => {
  const one = parseResult('RESULT: {"status":"done","result":"b","design":{"today":{"screen":"a","page":"p","picture":"q"}}}');
  assert.deepEqual(one.design.today, [{ screen: 'a', page: 'p', picture: 'q' }]);
  const mixed = parseResult('RESULT: {"status":"done","result":"b","design":{"today":["x",{"screen":"a"}]}}');
  assert.deepEqual(mixed.design.today, [{ screen: 'a' }]);
});
