// Seed 9 of the pass twin ran 170 changes before it showed a difference with no fault planted: the part that marks a ticket as cleared
// to start reads the heat verdict (a run stopped for heat clears when the machine cools), and its gate watched no table that
// a new verdict writes, so the engine marked the ticket one change late. Its gate now watches the 'gate' mark that setHeat writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twin } from './fixtures/pass-twin.mjs';
import { EVERY } from './fixtures/pass-twin-seed.mjs';

test('a run stopped for heat is marked cleared on the change the machine cools, seed 9 to change 200', { timeout: 240_000 }, async () => {
  const { diff } = await twin({ seed: 9, changes: 200, left: EVERY });
  assert.equal(diff, null, diff && `change ${diff.change} (${diff.name}): ${diff.what}\n  left:  ${diff.left}\n  right: ${diff.right}`);
});
