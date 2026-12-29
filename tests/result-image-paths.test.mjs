import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../adapters/agent/result.mjs';

// A constructed replay of a stopped design/draw step: "images" is a list of picture paths, not of objects.
test('images given as picture paths are read as screens, never sent back', () => {
  const images = Array.from({ length: 23 }, (_, i) => `.proof/shots/screen-${i}.png`);
  const got = parseResult('RESULT: ' + JSON.stringify({ status: 'done', result: 'drawn', images }));
  assert.equal(got.images.length, 23);
  assert.deepEqual(got.images[0], { label: 'screen-0', image: '.proof/shots/screen-0.png', shows: 'screen' });
});

test('images given as objects stay as they are', () => {
  const images = [{ label: 'Home', image: 'a.png', shows: 'diagram' }];
  assert.deepEqual(parseResult('RESULT: ' + JSON.stringify({ status: 'done', result: 'x', images })).images, images);
});
