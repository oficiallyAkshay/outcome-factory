// A field given as null is a field not given: a design audit gave "skill": null and was stopped by
// "$.skill: expected string, got null" after every resend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('a null text field is dropped, not a shape fault', () => {
  const got = parseResult('RESULT: {"status":"done","result":"audited","skill":null,"parts":[],"findings":[]}');
  assert.equal(got.status, 'done');
  assert.equal('skill' in got, false);
});

test('a null list or object field is dropped too', () => {
  const got = parseResult('RESULT: {"status":"done","result":"ok","evidence":null,"faultTest":null}');
  assert.equal(got.status, 'done');
});

test('an empty needs list is no need, not a shape fault', () => {
  const got = parseResult('RESULT: {"status":"blocked","result":"the push screen is away","needs":[]}');
  assert.equal(got.status, 'blocked');
  assert.equal('needs' in got, false);
});

test('a needs list of blank entries is no need, and blank entries are cut from a real one', () => {
  const blank = parseResult('RESULT: {"status":"blocked","result":"away","needs":[""," "]}');
  assert.equal('needs' in blank, false);
  const mixed = parseResult('RESULT: {"status":"blocked","result":"away","needs":["engine",""]}');
  assert.deepEqual(mixed.needs, ['engine']);
});
