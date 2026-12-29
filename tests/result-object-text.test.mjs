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
