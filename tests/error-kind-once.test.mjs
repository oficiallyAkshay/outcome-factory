import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/error-kind.mjs';
import { kindOf } from '../src/runner.mjs';
import { errorKind, KINDS } from '../adapters/github.mjs';

test('one classifier: the runner and the github adapter agree on every kind, silent included', () => {
  assert.ok(KINDS.includes('silent'));
  const cases = [Object.assign(new Error('x'), { kind: 'silent' }), new Error('API rate limit exceeded'), { conflict: true }, { checksFailed: true }, new Error('HTTP 502'), new Error('nope'), { timedOut: true }];
  for (const e of cases) { assert.equal(kindOf(e), classify(e)); assert.equal(errorKind(e), classify(e)); }
  assert.equal(errorKind(cases[0]), 'silent');
});
