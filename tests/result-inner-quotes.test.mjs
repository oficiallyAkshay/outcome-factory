import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

// A replay of a design/brief answer that was sent back after every resend: its text holds double quotes the agent did not escape.
test('a result text with unescaped double quotes is read, never sent back', () => {
  const line = 'RESULT: {"status":"done","result":"Brief: fit the card to its rows. The direction is the desk\'s own "dark tool-page" system, with a "one bar row" gap at 2 posts.","leftOut":[]}';
  const got = parseResult(line, { build: true });
  assert.equal(got.status, 'done');
  assert.match(got.result, /"dark tool-page" system/);
  assert.match(got.result, /"one bar row" gap/);
});

test('a well-formed result is read as before', () => {
  assert.equal(parseResult('RESULT: {"status":"done","result":"a, b","leftOut":[]}', { build: true }).result, 'a, b');
});

// A replay of a design/draw answer (the result-shape fault): quoted words in a row, split by commas, inside the result text.
test('a result text with quoted words split by commas is read, never sent back', () => {
  const line = 'RESULT: {"status":"done","result":"Pages saved; the "muted", "skipped" row uses the app\'s fill. All 100 pictures retaken or reused .","leftOut":[]}';
  const got = parseResult(line, { build: true });
  assert.equal(got.status, 'done');
  assert.match(got.result, /"muted", "skipped" row/);
});

// A replay of a design/brief answer (the result-shape fault, step design/brief): quoted page names followed by a colon or a bracket inside the result text.
test('a result text with a quoted word before a colon or a bracket is read, never sent back', () => {
  const line = 'RESULT: {"status":"done","result":"Audit brief, report-only. Goal: audit the "Post editor": Drafts, "Ready posts" and the "Account" tab [at 1500] on the live desk.","leftOut":[]}';
  const got = parseResult(line, { build: true });
  assert.equal(got.status, 'done');
  assert.match(got.result, /"Post editor": Drafts/);
  assert.match(got.result, /"Account" tab \[at 1500\]/);
  assert.deepEqual(got.leftOut, []);
});

// A replay of a design/draw answer (the result-shape fault): a kind that is neither word, and "met" given as one object.
test('a made-up kind and a met object are read, never sent back', () => {
  const line = 'RESULT: {"status":"done","result":"Pages drawn.","prKind":"design","met":{"1":"the page reads back as approved"},"leftOut":[]}';
  const got = parseResult(line, { build: true });
  assert.equal(got.status, 'done');
  assert.equal(got.prKind, 'fix');
  assert.deepEqual(got.met, [{ line: 1, evidence: 'the page reads back as approved' }]);
  const one = parseResult('RESULT: {"status":"done","result":"x","prKind":"Feature","met":{"line":2,"evidence":"e"},"leftOut":[]}', { build: true });
  assert.equal(one.prKind, 'feature');
  assert.deepEqual(one.met, [{ line: 2, evidence: 'e' }]);
});

// A replay of a design/brief answer (the result-shape fault, step design/brief): a note of more than 300 characters.
test('a note longer than its cap is cut, never sent back', () => {
  const long = 'Draw every control of the page in its own frame. '.repeat(10);
  const got = parseResult(`RESULT: {"status":"done","result":"Brief done.","note":"${long}","noNote":"${long}","leftOut":[]}`, { build: true });
  assert.equal(got.status, 'done');
  assert.equal(got.note.length, 300);
  assert.equal(got.noNote.length, 300);
});
