import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = f => readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), 'utf8');

// An open question has one definition in JS (openQuestion) and one in SQL (stageFacts); no other place defines it.
test('only stage.mjs and openQuestion define an open question', () => {
  const wait = src('steps.mjs').match(/'question\.answered':[^\n]*(\n[^\n]*)?/)[0];
  assert.match(wait, /openQuestion\(/, 'the question.answered wait calls openQuestion');
  assert.doesNotMatch(wait, /entries\(/, 'the wait does not read entries itself');
  assert.doesNotMatch(src('router.mjs'), /FROM entries WHERE kind='question'/, 'the planner derives asked from stageFacts');
  assert.match(src('router.mjs'), /stageFacts\(/);
});
