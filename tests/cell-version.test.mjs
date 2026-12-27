// A change to the cell raises its number in the same pull request; two changes that pick one number still leave an image.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { versionFault, imageTag } from '../scripts/cell-version.mjs';

test('a change to the cell with the same number is refused, naming the file to change', () => {
  const fault = versionFault(['cell/receiver/index.mjs', 'src/x.mjs'], '5.3.1\n', '5.3.1');
  assert.match(fault, /cell\/receiver\/index\.mjs/);
  assert.match(fault, /raise the number in cell\/VERSION/);
  assert.match(versionFault(['.github/workflows/cell-image.yml'], '5.3.1', '5.3.1'), /cell-image\.yml/);
});

test('a raised number, a change outside the cell, or the number alone passes', () => {
  assert.equal(versionFault(['cell/Dockerfile', 'cell/VERSION'], '5.3.1', '5.3.2\n'), null);
  assert.equal(versionFault(['src/x.mjs'], '5.3.1', '5.3.1'), null);
  assert.equal(versionFault(['cell/VERSION'], '5.3.1', '5.3.1'), null);
});

test('a number another change published first still publishes an image, under the number and the commit', () => {
  assert.equal(imageTag('5.3.2', false, 'abcdef0123'), '5.3.2');
  assert.equal(imageTag('5.3.2', true, 'abcdef0123'), '5.3.2-abcdef0');
  const wf = readFileSync(new URL('../.github/workflows/cell-image.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /raise the number" >&2; exit 1/, 'the workflow no longer ends main without an image');
  assert.match(wf, /scripts\/cell-version\.mjs tag/);
});

test('the gate runs the check on a pull request', () => {
  assert.match(readFileSync(new URL('../.github/workflows/gate.yml', import.meta.url), 'utf8'), /scripts\/cell-version\.mjs/);
});
