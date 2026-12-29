import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screenDiff } from '../src/screen.mjs';

const diff = ['diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -0,0 +1 @@', '+hello zorblax world'].join('\n');

test('the screen reads words given as pattern sources, as the engine hands them to a run', async () => {
  const stops = await screenDiff(diff, { words: ['zorb\\w+'] });
  assert.equal(stops[0].rule, 'private-words');
  assert.deepEqual(stops[0].lines[0].found, ['zorblax']);
});

test('the screen reads words given as regular expressions', async () => {
  assert.equal((await screenDiff(diff, { words: [/zorb\w+/i] })).length, 1);
  assert.deepEqual(await screenDiff(diff, { words: [] }), []);
});
