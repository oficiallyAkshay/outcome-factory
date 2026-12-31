// The throughput plan on a big board: the pass that plays the queue visits each waiting ticket once for each hour something changes, so
// its work grew with the square of the board, and held the engine's main thread for most of a second on 3,000 tickets (live 2026-12-30).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, FIXED } from '../src/throughput.mjs';

const lanes = [{ id: 'a', slots: 2, off: false }, { id: 'b', slots: 2, off: false }];
const T = (id, o = {}) => ({ id, job: 'build', intent: 'open', stage: 'ready', blockers: [], rank: 0, ...o });
const run = (tickets, o = {}) => plan(tickets, {
  lanes, total: 4, hours: FIXED, route: t => t.lane, streamOf: t => t.lane, used: {}, before: (a, b) => a.id.localeCompare(b.id), ...o,
});

test('a board of 3,000 tickets in chains is played with the same hours, and asks for the place of each ticket once', () => {
  // 600 outcomes of 5 tickets each, every ticket behind the one before it: the queue has one new hour for each finished ticket
  const tickets = [];
  for (let g = 0; g < 600; g++) for (let i = 0; i < 5; i++) tickets.push(T(`t${String(g).padStart(3, '0')}-${i}`, { lane: g % 2 ? 'a' : 'b', blockers: i ? [`t${String(g).padStart(3, '0')}-${i - 1}`] : [] }));
  let routed = 0;
  const p = run(tickets, { route: t => { routed++; return t.lane; }, streamOf: t => { routed++; return t.lane; } });
  for (const s of p.streams) {
    assert.equal(s.n, 1500, 'every ticket of the stream is counted');
    assert.equal(s.hours, 255, '1,500 tickets of 0.34 hours on 2 slots');
  }
  assert.equal(p.n, 3000);
  assert.ok(routed <= 4 * tickets.length, `the plan asked for a place ${routed} times for ${tickets.length} tickets: once for each ticket is the room`);
});

test('tickets that bypass the machine total still start when every slot of the total is taken', () => {
  const tickets = [T('a1', { lane: 'a' }), T('a2', { lane: 'a' }), T('b1', { lane: 'b' }), T('b2', { lane: 'b' }), T('late1', { lane: 'a', late: true })];
  const p = run(tickets, { total: 2, lanes: [{ id: 'a', slots: 3, off: false }, { id: 'b', slots: 3, off: false }] });
  assert.equal(p.streams.find(s => s.id === 'a').hours, 0.34, 'the late ticket and the first ticket start at hour 0, the next one waits for a slot of the total');
});
