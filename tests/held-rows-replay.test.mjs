// A replay of recorded changes: after each change the rows `moved()` sends, applied to a client's copy, leave it equal to a full read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldRows } from '../src/held-rows.mjs';

test('applying each moved row after every recorded change leaves 0 differences from a full read', () => {
  let board = Array.from({ length: 200 }, (_, i) => ({ id: `T-${i}`, v: 0 }));
  const held = heldRows({ rows: () => board }), client = new Map();
  held.reset();
  for (const t of board) client.set(t.id, JSON.stringify(t));
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let step = 0; step < 300; step++) {
    const i = Math.floor(next() * board.length), kind = next();
    board = board.slice(); // the list memo keeps the objects of rows that did not move
    if (kind < 0.7) board[i] = { ...board[i], v: board[i].v + 1 };
    else if (kind < 0.8) board[i] = { ...board[i] }; // a new object with the same content: it moves nothing
    else if (kind < 0.9) board.splice(i, 1);
    else board.push({ id: `N-${step}`, v: 0 });
    const m = held.moved();
    for (const t of m.rows) client.set(t.id, JSON.stringify(t));
    if (m.gone) for (const id of [...client.keys()]) if (!board.some(t => t.id === id)) client.delete(id);
    assert.equal(held.differences(m.all), 0, `step ${step}`);
    assert.deepEqual([...client.entries()].sort(), board.map(t => [t.id, JSON.stringify(t)]).sort(), `client copy at step ${step}`);
  }
});
