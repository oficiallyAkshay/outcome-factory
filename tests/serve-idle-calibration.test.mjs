import test from 'node:test';
import assert from 'node:assert/strict';
import { loops, BUSY_MAX } from './fixtures/serve-idle.mjs';

// The run that stopped a pull request: 0.79 CPU s of the engine against a loop of 12.7 ms on a fast CI runner read as 62 loops.
test('a fast calibration loop does not turn the usual CPU of the engine into a failure', () => {
  assert.ok(loops(790, 12.7) <= BUSY_MAX, `read ${loops(790, 12.7)} loops`);
});

test('an engine pass that costs several times more still fails, however fast the loop', () => {
  assert.ok(loops(3200, 12.7) > BUSY_MAX);
  assert.ok(loops(3200, 40) > BUSY_MAX * 1.3);
});

test('a slow machine still raises the bar in step', () => {
  assert.equal(loops(2000, 50), 40);
});
