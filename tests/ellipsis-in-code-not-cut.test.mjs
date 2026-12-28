import test from 'node:test';
import assert from 'node:assert/strict';
import { cutFindings } from '../src/picks.mjs';

const one = text => [{ key: 'k', title: 't', plain: text }];

test('a code ellipsis is not a cut sentence', () => {
  assert.equal(cutFindings(one('The call f(...) takes any count.')).length, 0);
  assert.equal(cutFindings(one('It reads <path>...] and stops.')).length, 0);
});

test('a sentence that stops with dots is still a cut', () => {
  assert.equal(cutFindings(one('The result is that the owner sees...')).length, 1);
  assert.equal(cutFindings(one('The result is that the owner sees… and more')).length, 1);
});
