import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorText } from '../src/error-text.mjs';

test('an error with a message keeps its message', () => assert.equal(errorText(new Error('boom')), 'boom'));
test('an error with an empty message says what is left of it', () => {
  const t = errorText(Object.assign(new Error(''), { code: 3, kind: 'fatal' }));
  assert.match(t, /empty error/);
  assert.match(t, /code 3/);
  assert.match(t, /kind fatal/);
});
test('a thrown nothing is still worded', () => {
  assert.match(errorText(undefined), /empty error/);
  assert.equal(errorText('plain'), 'plain');
});
