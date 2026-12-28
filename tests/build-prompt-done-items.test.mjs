// The build prompt names the done-item list: `met` for a met Done-when item and `line` on the leftOut entry of an open one, and its
// example result passes the end check (src/build-findings.mjs unaccountedLines), so a build is not sent back once by design.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseResult } from '../adapters/agent/result.mjs';
import { unaccountedLines } from '../src/build-findings.mjs';

const prompt = readFileSync(new URL('../template/index/build.md', import.meta.url), 'utf8');

test('the build prompt names met and line, and its example result accounts for every item', () => {
  assert.match(prompt, /"met"/);
  assert.match(prompt, /"line"/);
  const example = prompt.split('\n').find(l => l.includes('Example of a done result:'));
  assert.ok(example, 'the prompt holds an example result line');
  const json = example.slice(example.indexOf('RESULT:'));
  const out = parseResult(json, { build: true });
  assert.equal(out.status, 'done');
  assert.deepEqual(unaccountedLines({ body: 'Goal\n\n## Done when\n- First item\n- Second item' }, out), []);
});
