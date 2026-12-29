import { test } from 'node:test';
import assert from 'node:assert/strict';
import { within } from './fixtures/load-board.mjs';

test('a start step of the load test that never answers fails by name and can be run again', async () => {
  await assert.rejects(within(new Promise(() => {}), 20, 'the engine'), e => e.startStuck === true && /the engine did not answer within/.test(e.message));
  assert.equal(await within(Promise.resolve(7), 20, 'x'), 7);
  await assert.rejects(within(Promise.reject(new Error('boom')), 20, 'x'), e => e.message === 'boom' && !e.startStuck);
});
