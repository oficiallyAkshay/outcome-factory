// A leftOut entry whose "skipped" mark gives its round as a text still reads: a design/brief run stopped on
// "$.leftOut[0].skipped.round: expected integer, got string" after every resend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

const line = rounds => `RESULT: ${JSON.stringify({ status: 'done', result: 'ok', leftOut: rounds.map((r, i) => ({ part: `part ${i}`, state: 'own', repo: 'r', skipped: { ticket: 'T-1', round: r } })) })}`;

test('a skipped round given as a text is the number in it', () => {
  for (const build of [false, true]) {
    const r = parseResult(line(['2', 'round 3']), { build });
    assert.deepEqual(r.leftOut.map(e => e.skipped.round), [2, 3]);
  }
});

test('a skipped round with no number is still refused', () => {
  assert.throws(() => parseResult(line(['none']), { build: true }), /skipped\.round/);
});
