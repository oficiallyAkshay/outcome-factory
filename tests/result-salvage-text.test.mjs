import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

// A replay of a design/brief answer (the result-shape fault): a long brief with raw tabs, a stray backslash and quotes in odd places.
test('a brief text with a raw tab, a stray backslash and loose quotes is read, never sent back', () => {
  const line = 'RESULT: {"status":"done","result":"Brief: draw one new 800x480 note (warm #f5f4f1 dotted ground, #e0a526 amber for the "Scheduled" tag)\t and a path C:\\x\\y; the "a":"b" pair stays.","leftOut":[]}';
  const got = parseResult(line, { build: true });
  assert.equal(got.status, 'done');
  assert.match(got.result, /^Brief: draw one new 800x480 note/);
  assert.match(got.result, /"Scheduled" tag/);
  assert.deepEqual(got.leftOut, []);
});

test('a brief text cut short with no closing is read, with the missing list left to the build check', () => {
  const got = parseResult('RESULT: {"status":"done","result":"Brief: draw one new 800x480 note in the house style, amber for th');
  assert.equal(got.status, 'done');
  assert.match(got.result, /amber for th$/);
});
