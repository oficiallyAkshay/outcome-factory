// leftOut and met given as plain texts are read as entries: a design step was stopped by "$.leftOut[0]: expected object, got string"
// after every resend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('texts in leftOut and met become entries', () => {
  const got = parseResult('RESULT: {"status":"done","result":"ok","leftOut":["a part","another part"],"met":["read it back","saw it"]}');
  assert.deepEqual(got.leftOut, [{ part: 'a part', state: 'own' }, { part: 'another part', state: 'own' }]);
  assert.deepEqual(got.met, [{ line: 1, evidence: 'read it back' }, { line: 2, evidence: 'saw it' }]);
});

test('entries given as objects stay as they are', () => {
  const got = parseResult('RESULT: {"status":"done","result":"ok","leftOut":[{"part":"x","state":"live"}],"met":[{"line":3,"evidence":"e"}]}');
  assert.deepEqual(got.leftOut, [{ part: 'x', state: 'live' }]);
  assert.deepEqual(got.met, [{ line: 3, evidence: 'e' }]);
});

test('a build still gets a text in leftOut sent back, as its state is a decision', () => {
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"ok","leftOut":["a part"]}', { build: true }), /expected object, got string/);
});
