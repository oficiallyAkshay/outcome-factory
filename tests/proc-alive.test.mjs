import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alive } from '../src/proc-start.mjs';

test('a running process reads alive', () => assert.equal(alive(process.pid), true));
test('a bad pid reads dead', () => {
  for (const bad of [NaN, undefined, null, 'abc', 0, -1, 1.5, 2 ** 31]) assert.equal(alive(bad), false, String(bad));
});
