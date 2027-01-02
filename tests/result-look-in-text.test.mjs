// lookIn given as a text was a shape fault after every resend ("$.lookIn: expected number, got string").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('lookIn given as a text is read as that number of minutes', () => {
  const got = parseResult('RESULT: {"status":"waiting","result":"a job runs","waitsFor":"look-again","lookIn":"30 minutes"}');
  assert.equal(got.status, 'waiting');
  assert.equal(got.lookIn, 30);
});

test('lookIn given as a text with no number is dropped', () => {
  const got = parseResult('RESULT: {"status":"waiting","result":"a job runs","waitsFor":"look-again","lookIn":"soon"}');
  assert.equal(got.lookIn, undefined);
});
