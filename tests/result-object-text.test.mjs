import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('a result given as an object is read as its text, never sent back', () => {
  const line = 'RESULT: ' + JSON.stringify({ status: 'blocked', result: { title: 'Which option do you want?', detail: 'x' } });
  const got = parseResult(line);
  assert.equal(got.status, 'blocked');
  assert.equal(got.result, 'Which option do you want?');
});

test('an object result with no text field joins its string values', () => {
  const got = parseResult('RESULT: ' + JSON.stringify({ status: 'done', result: { a: 'one', b: 'two' } }));
  assert.equal(got.result, 'one: two');
});
