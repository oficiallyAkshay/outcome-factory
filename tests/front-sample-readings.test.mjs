// The live sample of the front process against a full read: what makes a reading bad, and what the sampler reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSampler, judge } from '../src/front-sample.mjs';
const rows = n => Array.from({ length: n }, (_, i) => ({ id: `T-${i}`, title: `t${i}` }));
function sampler({ planted, board, now }) {
  const state = { change: board, rows: rows(3) };
  const s = createSampler({ read: async () => ({ rows: structuredClone(state.rows), change: state.change }), peek: async () => state.change, now: () => now.t, sleep: async ms => { now.t += ms; }, pollMs: 100 });
  return { s, state };
}

test('a planted wrong row gives a bad reading', async () => {
  const now = { t: 0 }, { s, state } = sampler({ board: 7, now });
  await s.fill(); s.heldChange = 7;
  assert.equal((await s.sample()).ok, true);
  state.change = 8; s.heldChange = 8; s.held.set('T-1', { id: 'T-1', title: 'wrong' });
  assert.equal((await s.sample()).healed, true, 'a first standing difference is healed');
  state.change = 9; s.heldChange = 9; s.held.set('T-1', { id: 'T-1', title: 'wrong again' });
  const r = await s.sample();
  assert.equal(r.ok, false); assert.equal(r.differences, 1);
});

test('an answer that never arrives gives a bad reading, and a sample of an unchanged board gives none', async () => {
  const now = { t: 0 }, { s, state } = sampler({ board: 7, now });
  await s.fill(); s.heldChange = 7;
  assert.equal(await s.sample().then(r => r.ok), true);
  assert.equal(await s.sample(), null, 'the board did not change');
  state.change = 8; state.rows[0] = { id: 'T-0', title: 'new' }; // the stream never delivers it
  const r = await s.sample(); // the wait for the stream runs its full 2 seconds, then the reading is bad
  assert.equal(r.ok, false); assert.ok(r.behindMs > 2000);
});
