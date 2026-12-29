import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('a result given as an object is read as its text, never sent back', () => {
  const line = 'RESULT: ' + JSON.stringify({ status: 'blocked', result: { title: 'Which option do you want?', detail: 'x' } });
  const got = parseResult(line);
  assert.equal(got.status, 'blocked');
  assert.equal(got.result, 'Which option do you want?');
});

test('an object result with no text field joins its string values', () => {
  const got = parseResult('RESULT: ' + JSON.stringify({ status: 'done', result: { a: 'one', b: 'two' } }));
  assert.equal(got.result, 'one: two');
});

// A constructed replay of a stopped audit build: the last message holds only the findings list, with no RESULT line and no status.
test('an answer that is a bare findings list is a done result with those findings', () => {
  const list = [{ key: 'slow-step', title: 'A slow step', problem: 'It takes long.', evidence: '12 s' }];
  for (const text of [JSON.stringify(list), '```json\n' + JSON.stringify(list, null, 2) + '\n```', 'Findings:\n' + JSON.stringify(list)]) {
    const got = parseResult(text);
    assert.equal(got.status, 'done');
    assert.equal(got.findings.length, 1);
  }
});

// A constructed replay of a stopped audit build: the answer is the findings list with words and brackets around it, or the empty list.
test('a findings list among words with brackets, and the empty list, are done results', () => {
  const list = [{ key: 'slow-step', title: 'A slow step', problem: 'It takes long.', evidence: '12 s' }];
  for (const text of [JSON.stringify(list) + '\nSee [1] for more.', 'Findings (2 of [3]):\n' + JSON.stringify(list)]) {
    assert.equal(parseResult(text).findings.length, 1);
  }
  for (const text of ['[]', '```json\n[]\n```', 'No findings.\n[]']) {
    const got = parseResult(text);
    assert.equal(got.status, 'done');
    assert.deepEqual(got.findings, []);
  }
  assert.throws(() => parseResult('Nothing [] here, I think.'), /no RESULT line/);
});
