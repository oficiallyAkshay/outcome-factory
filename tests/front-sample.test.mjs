import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSampler, readConsistent } from '../src/front-sample.mjs';

const row = (id, v) => ({ id, v });

test('a message that arrives while the board is read again is kept, not overwritten by the older read', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => { const snap = { rows: board.rows.map(r => ({ ...r })), change: board.change }; await gate; return snap; };
  const s = createSampler({ read, peek: async () => board.change });
  const first = s.apply('5', 'board', {});
  const second = s.apply('6', 'ticket', row('B', 2)); // arrives while the read for the first still runs
  release();
  await Promise.all([first, second]);
  assert.deepEqual([...s.held.keys()].sort(), ['A', 'B']);
  assert.equal(s.heldChange, 6);
});

test('a list read that changes between pages is read again, so no page comes from another change', async () => {
  const calls = [];
  const pages = [
    [{ change: 1, rows: [row('A', 1), row('B', 1)] }, { change: 2, rows: [row('C', 1)] }], // the board moved between the pages
    [{ change: 2, rows: [row('A', 1), row('B', 1)] }, { change: 2, rows: [row('C', 1)] }],
  ];
  let pass = 0, n = 0;
  const page = async offset => { calls.push(offset); const p = pages[pass][n++]; if (n === 2) { pass++; n = 0; } return p; };
  const out = await readConsistent(page, 2);
  assert.equal(out.change, 2);
  assert.deepEqual(out.rows.map(r => r.id), ['A', 'B', 'C']);
  assert.equal(calls.length, 4);
});

test('rows that changed while the stream was down are read again when it comes back', async () => {
  const board = { rows: [row('A', 1)], change: 5 };
  const s = createSampler({ read: async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change }), peek: async () => board.change });
  await s.fill();
  board.rows = [row('A', 2), row('B', 1)]; board.change = 9; // the stream was down: no message told the held board
  await s.resync();
  assert.deepEqual([...s.held.values()], [row('A', 2), row('B', 1)]);
  assert.equal(s.heldChange, 9);
  assert.equal((await s.sample()).differences, 0);
});
