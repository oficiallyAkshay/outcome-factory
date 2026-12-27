import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

test('a 5000-dash line is read in linear time', () => {
  const t = process.hrtime.bigint();
  assert.throws(() => parseResult('-'.repeat(5000) + ' x'), /no RESULT line/);
  assert.throws(() => parseResult('- '.repeat(5000) + 'x'), /no RESULT line/);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 1000);
});

test('marked RESULT lines still parse', () => {
  for (const pre of ['', '> ', '- ', '**', '`', '## ', '> - * ']) {
    const r = parseResult(`text\n${pre}RESULT: {"status":"done","result":"ok"}`);
    assert.equal(r.status, 'done');
  }
});
