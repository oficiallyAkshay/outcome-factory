// A blocked answer with "needs": [] names nothing it lacks: it is a field not given, not a shape fault.
// A design step was stopped by "$.needs: fewer than 1 items" after every resend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('an empty needs list is dropped, not a shape fault', () => {
  const got = parseResult('RESULT: {"status":"blocked","result":"Which look?","needs":[]}');
  assert.equal(got.status, 'blocked');
  assert.equal('needs' in got, false);
});

test('an empty needs text is dropped too', () => {
  const got = parseResult('RESULT: {"status":"blocked","result":"Which look?","needs":""}');
  assert.equal('needs' in got, false);
});

test('a named need is kept', () => {
  const got = parseResult('RESULT: {"status":"blocked","result":"no browser","needs":["signed-in-browser"]}');
  assert.deepEqual(got.needs, ['signed-in-browser']);
});
