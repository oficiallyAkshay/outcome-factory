// A met entry (or open entry) whose line is a text ("1", "Line 2", "3.") was a shape fault after every resend
// ("$.met[0].line: expected integer, got string"). The number in the text is the line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('met lines given as texts are read as their numbers', () => {
  const said = { status: 'done', result: 'drawn', met: [{ line: '1', evidence: 'a' }, { line: 'Line 2', evidence: 'b' }, { line: '3.', evidence: 'c' }, { line: ' 4 ', evidence: 'd' }], leftOut: [] };
  const got = parseResult(`RESULT: ${JSON.stringify(said)}`);
  assert.deepEqual(got.met.map(m => m.line), [1, 2, 3, 4]);
});

test('an open entry whose line is a text is read as its number', () => {
  const got = parseResult('RESULT: {"status":"done","result":"x","leftOut":[{"part":"p","line":"2","state":"own"}]}');
  assert.equal(got.leftOut[0].line, 2);
});

test('a line with no number in it is still refused', () => {
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"x","met":[{"line":"clicks-draw-at","evidence":"a"}],"leftOut":[]}'), /expected integer/);
});

test('a line given with a long label or a trailing text is read as its first number', () => {
  const said = { status: 'done', result: 'drawn', met: [{ line: 'Done when 1', evidence: 'a' }, { line: '2: the page matches', evidence: 'b' }, { line: 'Done-when item #3 (of 3)', evidence: 'c' }], leftOut: [] };
  const got = parseResult(`RESULT: ${JSON.stringify(said)}`);
  assert.deepEqual(got.met.map(m => m.line), [1, 2, 3]);
});

test('a line named in words, or after a long label, is read as its number (replay of a stopped design/build)', () => {
  const said = { status: 'done', result: 'x', met: [{ line: 'Done when item one', evidence: 'a' }, { line: 'The second item of the ticket, which asks for a replay of the run: 2', evidence: 'b' }], leftOut: [] };
  const got = parseResult(`RESULT: ${JSON.stringify(said)}`);
  assert.deepEqual(got.met.map(m => m.line), [1, 2]);
});

test('a line named by its ordinal is read as its number (replay of a stopped design/build)', () => {
  const said = { status: 'done', result: 'x', met: [{ line: 'first', evidence: 'a' }, { line: 'Second item', evidence: 'b' }, { line: 'third', evidence: 'c' }], leftOut: [] };
  const got = parseResult(`RESULT: ${JSON.stringify(said)}`);
  assert.deepEqual(got.met.map(m => m.line), [1, 2, 3]);
});
