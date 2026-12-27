// The shipped review instructions leave room for the outcome's text in the default prompt budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SHIPPED, composeIndex } from '../src/instructions.mjs';

const BUDGET = 60000, LEAVE = 30000;
test('review.md is under 30,000 characters and leaves 30,000 of the default budget', () => {
  const size = readFileSync(`${SHIPPED}/review.md`, 'utf8').length;
  assert.ok(size < 30000 && BUDGET - size >= LEAVE, `review.md is ${size} characters`);
});
test('the line review, the watch look and the filing run leave at least 30,000 characters of the budget', () => {
  for (const mode of ['line', 'watch', 'filing']) {
    const { text } = composeIndex({ file: `${SHIPPED}/review.md`, mode, proof: 'x' });
    assert.ok(BUDGET - text.length >= LEAVE, `${mode}: ${text.length} characters`);
  }
});
test('the filing rules are given to the whole review and the filing run only', () => {
  const has = mode => composeIndex({ file: `${SHIPPED}/review.md`, mode, proof: 'x' }).text.includes('## Filing');
  assert.ok(has('whole') && has('filing') && !has('line') && !has('watch'));
});
