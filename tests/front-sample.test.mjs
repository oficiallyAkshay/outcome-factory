import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSampler, judge, readConsistent, streamParser } from '../src/front-sample.mjs';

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

test('a stream that dropped and came back reads the board again, so rows changed while it was away are not a bad reading', async () => {
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  const s = createSampler({ read, peek: async () => board.change, sleep: async () => {} });
  await s.fill();
  board.rows = [row('A', 2), row('B', 1)]; board.change = 9; // changes while the stream is down: no message reaches the sampler
  await s.reconnected();
  assert.equal(s.heldChange, 9);
  const r = await s.sample();
  assert.equal(r.ok, true);
  assert.equal(r.differences, 0);
});

test('a burst of board messages asks for one more read, not one read each', async () => {
  let reads = 0, release;
  const gate = new Promise(r => { release = r; });
  const read = async () => { reads++; await gate; return { rows: [row('A', 1)], change: 5 }; };
  const s = createSampler({ read, peek: async () => 5 });
  const all = [];
  for (let i = 1; i <= 200; i++) all.push(s.apply(String(i), 'board', {}));
  all.push(s.apply('201', 'ticket', row('B', 2)));
  release();
  await Promise.all(all);
  assert.ok(reads <= 2, `${reads} reads`);
  assert.deepEqual([...s.held.keys()].sort(), ['A', 'B']);
  assert.equal(s.heldChange, 201);
});

test('messages of a chunk that arrives while an earlier one is applied keep their order', async () => {
  const seen = [];
  const feed = streamParser(async (id) => { await new Promise(r => setTimeout(r, id === '1' ? 20 : 0)); seen.push(id); });
  const m = id => `id: ${id}\nevent: ticket\ndata: {"id":"T"}\n\n`;
  const a = feed(m(1) + m(2).slice(0, 10));
  const b = feed(m(2).slice(10) + m(3));
  await Promise.all([a, b]);
  assert.deepEqual(seen.sort(), ['1', '2', '3']);
  // the apply calls themselves happened in order: record call order separately
  const calls = [];
  const feed2 = streamParser(id => { calls.push(id); return new Promise(r => setTimeout(r, 10)); });
  const x = feed2(m(1) + m(2)), y = feed2(m(3));
  assert.deepEqual(calls, ['1', '2', '3']);
  await Promise.all([x, y]);
});

test('a slow full read does not count as a board that is behind: the wait for the stream starts when the read ends', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  let s;
  const read = async () => { const snap = { rows: board.rows.map(r => ({ ...r })), change: board.change }; clock += 30_000; return snap; };
  const sleep = async () => { clock += 100; await s.apply('6', 'ticket', row('B', 1)); }; // the stream message arrives just after the read
  s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep });
  await s.fill();
  board.rows = [row('A', 1), row('B', 1)]; board.change = 6;
  const r = await s.sample();
  assert.equal(r.differences, 0);
  assert.equal(r.ok, true);
  assert.equal(r.behindMs, 0);
});

test('a board that equals a full read is not behind, even when its change number moved with no message', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  const sleep = async ms => { clock += ms; };
  const s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep });
  await s.fill();
  board.change = 9; // a change that moved no row: the stream sends no ticket message for it
  const r = await s.sample();
  assert.equal(r.differences, 0);
  assert.equal(r.behindMs, 0);
  assert.equal(r.ok, true);
  assert.ok(clock < 100, `waited ${clock} ms for a message that never comes`);
});

test('a board that differs and never catches up is a bad reading, and one that catches up in time is a good one', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  let s;
  const sleep = async ms => { clock += ms; if (clock >= 500 && board.late) await s.apply('6', 'ticket', row('B', 1)); };
  s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep });
  await s.fill();
  board.rows = [row('A', 1), row('B', 1)]; board.change = 6; board.late = true;
  const good = await s.sample();
  assert.equal(good.ok, true);
  assert.equal(good.behindMs, 0);
  board.rows = [row('A', 2), row('B', 1)]; board.change = 7; board.late = false;
  const bad = await s.sample();
  assert.equal(bad.ok, false);
  assert.equal(bad.differences, 1);
});

test('a row that moved by a clock, with no change number, is sent at the next catch-up and is no bad reading', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  let s;
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  // The clock moved row A at the read; the stream's catch-up sends it 4 s later, under the same change number.
  const sleep = async ms => { clock += ms; if (clock >= 4000) await s.apply('5', 'ticket', row('A', 2)); };
  s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep });
  await s.fill();
  board.rows = [row('A', 2)]; board.change = 5;
  const r = await s.sample();
  assert.equal(r.differences, 0);
  assert.equal(r.ok, true);
});

test('a row that stays different after the catch-up window is still a bad reading', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  const s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep: async ms => { clock += ms; } });
  await s.fill();
  board.rows = [row('A', 2)];
  const first = await s.sample();
  assert.equal(first.differences, 1);
  assert.equal(first.healed, true);
  board.rows = [row('A', 3)]; board.change = 6; s.held.set('A', row('A', 2));
  const r = await s.sample();
  assert.equal(r.differences, 1);
  assert.equal(r.ok, false);
});

test('a row the stream moved while a slow full read ran is no bad reading: the read is older than the held board', async () => {
  let clock = 0, v = 1, change = 6;
  let s;
  // Each read takes its snapshot, then a step moves row A and the stream delivers it before the read returns: a busy board is never
  // read at the change the stream has reached.
  const read = async () => { const snap = { rows: [row('A', v), row('B', 1)], change }; v++; change++; await s.apply(String(change), 'ticket', row('A', v)); return snap; };
  s = createSampler({ read, peek: async () => change, now: () => clock, sleep: async ms => { clock += ms; } });
  s.held = new Map([['A', row('A', 1)], ['B', row('B', 1)]]); s.heldChange = 6;
  const r = await s.sample();
  assert.equal(r.differences, 0);
  assert.equal(r.ok, true);
});

test('a row a clock moved while a slow full read ran is no bad reading: it keeps the change number the read has', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  let s;
  // The read takes its snapshot, then a clock moves row A (no new change number) and the stream sends it before the read returns.
  const read = async () => { const snap = { rows: board.rows.map(r => ({ ...r })), change: board.change }; clock += 3000; await s.apply('5', 'ticket', row('A', 2)); clock += 1; return snap; };
  s = createSampler({ read, peek: async () => 6, now: () => clock, sleep: async ms => { clock += ms; }, settleMs: 0 });
  s.held = new Map([['A', row('A', 1)]]); s.heldChange = 5; s.filledAt = 5;
  const r = await s.sample();
  assert.equal(r.differences, 0);
  assert.equal(r.ok, true);
});

test('a row a clock moved, sent with the change number the read already holds, is kept when it arrives while the board is read again', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const read = async () => { const snap = { rows: [row('A', 1)], change: 5 }; await gate; return snap; };
  const s = createSampler({ read, peek: async () => 5 });
  const first = s.apply('5', 'board', {});
  const second = s.apply('5', 'ticket', row('A', 2)); // a clock moved the row: the stream sends it under the number it already had
  release();
  await Promise.all([first, second]);
  assert.deepEqual(s.held.get('A'), row('A', 2));
});

test('rows the clock keeps moving between reads are no bad reading, but a row that stands still and differs is', async () => {
  const run = async still => {
    let clock = 0, n = 0;
    const board = { change: 5 };
    // Row A changes at every read (a clock text) and the stream does not send it in time; row B never changes.
    const read = async () => { n++; return { rows: [row('A', n), row('B', still ? 2 : 1)], change: board.change }; };
    const s = createSampler({ read, peek: async () => board.change + 1, now: () => clock, sleep: async ms => { clock += ms; } });
    s.held = new Map([['A', row('A', 0)], ['B', row('B', 1)]]); s.heldChange = 5; s.filledAt = 5;
    return s.sample();
  };
  const moving = await run(false);
  assert.equal(moving.differences, 0);
  assert.equal(moving.ok, true);
  const standing = await run(true);
  assert.equal(standing.differences, 1);
  assert.equal(standing.healed, true);
});

test('a bad reading names the rows and fields that differ, so the alarm shows the cause and not only a count', async () => {
  let clock = 0;
  const read = async () => ({ rows: [{ id: 'A', stage: 'done', text: 'x' }, { id: 'B', stage: 'ready' }, { id: 'C', stage: 'new' }], change: 5 });
  const s = createSampler({ read, peek: async () => 6, now: () => clock, sleep: async ms => { clock += ms; } });
  s.held = new Map([['A', { id: 'A', stage: 'done', text: 'y' }], ['B', { id: 'B', stage: 'ready' }], ['Z', { id: 'Z' }]]); s.heldChange = 5; s.filledAt = 5;
  const r = await s.sample();
  assert.equal(r.healed, true);
  assert.match(r.detail, /^healed: 3 difference\(s\) between the held board and a full read, 0 ms behind the board; 1 row\(s\) differ in text x1 \(A\), 1 only in the read, 1 only held; first: A text held "y" read "x"$/);
});

test('a good reading keeps the plain detail', () => {
  assert.equal(judge({ differences: 0, heldChange: 5, boardChange: 5, behindSince: null, now: 0, info: 'x' }).detail, '0 difference(s) between the held board and a full read, 0 ms behind the board');
});

test('a first standing difference is healed by reading the board again and is no bad reading; the same fault in the next sample is', async () => {
  let clock = 0;
  const board = { rows: [row('A', 1)], change: 5 };
  const read = async () => ({ rows: board.rows.map(r => ({ ...r })), change: board.change });
  const s = createSampler({ read, peek: async () => board.change, now: () => clock, sleep: async ms => { clock += ms; } });
  await s.fill();
  board.rows = [row('A', 2)];
  const first = await s.sample();
  assert.equal(first.ok, true);
  assert.equal(first.healed, true);
  assert.match(first.detail, /^healed: 1 difference\(s\)/);
  assert.equal(s.held.get('A').v, 2);
  // the stream then keeps up: the next sample is clean and clears the mark
  board.rows = [row('A', 3)]; board.change = 7;
  await s.apply('7', 'ticket', row('A', 3));
  assert.equal((await s.sample()).differences, 0);
  // a difference after a clean sample is healed again, not a bad reading
  board.rows = [row('A', 4)]; board.change = 8; s.heldChange = 8;
  assert.equal((await s.sample()).ok, true);
  // and two in a row are a bad reading
  board.rows = [row('A', 5)]; board.change = 9; s.heldChange = 9;
  assert.equal((await s.sample()).ok, false);
});

test('a row sent under the change number of a read that began after it arrived does not replace the newer read', async () => {
  let release, calls = 0, clock = 0;
  const gate = new Promise(r => { release = r; });
  // The first read waits; the second reads the same change number with the row a clock moved meanwhile.
  const read = async () => { calls++; if (calls === 1) { const snap = { rows: [row('A', 1)], change: 5 }; await gate; return snap; } return { rows: [row('A', 3)], change: 5 }; };
  const s = createSampler({ read, peek: async () => 5, now: () => clock });
  const first = s.apply('5', 'board', {});
  clock = 10; const second = s.apply('5', 'ticket', row('A', 2)); // arrives while the first read runs
  clock = 11; const third = s.apply('5', 'board', {}); // asks for one more read, which begins after the row arrived
  clock = 20; release();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  assert.deepEqual(s.held.get('A'), row('A', 3));
});

test('a list read that never holds one change across its pages is no reading, so a moving big board is no bad reading', async () => {
  // The board moves between the pages on every pass, so the read is torn (a row shifts from one page to the next). Compared with the
  // held board it would show a difference that no stream fault made.
  const s = createSampler({ read: async () => ({ rows: [row('A', 1)], change: 6, steady: false }), peek: async () => 6, sleep: async () => {} });
  s.held = new Map([['A', row('A', 1)], ['B', row('B', 1)]]); s.heldChange = 6;
  assert.equal(await s.sample(), null);
  assert.equal(s.last, null);
});

test('readConsistent says whether a pass held one change across its pages', async () => {
  let c = 0;
  const torn = await readConsistent(async offset => (offset === 0 ? { change: ++c, rows: [row('A', 1), row('B', 1)] } : { change: ++c, rows: [row('C', 1)] }), 2, 3);
  assert.equal(torn.steady, false);
  const calm = await readConsistent(async offset => (offset === 0 ? { change: 4, rows: [row('A', 1), row('B', 1)] } : { change: 4, rows: [row('C', 1)] }), 2, 3);
  assert.equal(calm.steady, true);
});

test('a difference names its first row, field and both values, so the kind of change that caused it can be read', async () => {
  const { describeDifferences } = await import('../src/front-sample.mjs');
  const held = new Map([['A', { id: 'A', stage: 'running', act: 'one' }], ['B', { id: 'B', stage: 'ready' }]]);
  const text = describeDifferences(held, [{ id: 'A', stage: 'done', act: 'one' }, { id: 'B', stage: 'ready' }]);
  assert.match(text, /first: A stage held "running" read "done"/);
  assert.doesNotMatch(describeDifferences(held, [{ id: 'A', stage: 'running', act: 'one' }, { id: 'B', stage: 'ready' }]), /first:/);
});
