// A "blocked, with needs" answer fails the run on its place, except on the last place (this machine) when the sheet says this machine
// has every need named: no place is left to go to, so it was only a placefail alarm (adapters/agent/cells.mjs failsOnPlace).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failsOnPlace } from '../adapters/agent/cells.mjs';

const far = { has: { here: ['engine', 'mac'], other: ['browser'], cells: [] } };

test('this machine keeps the run when it has every need named', () => {
  assert.equal(failsOnPlace(far, 'here', ['engine']), false);
  assert.equal(failsOnPlace(far, 'here', ['engine', 'mac']), false);
});

test('this machine fails the run for a need it lacks, and other places always fail it', () => {
  assert.equal(failsOnPlace(far, 'here', ['engine', 'browser']), true);
  assert.equal(failsOnPlace(far, 'other', ['engine']), true);
  assert.equal(failsOnPlace(far, 'cells', ['mac']), true);
  assert.equal(failsOnPlace(undefined, 'here', ['engine']), true);
});
