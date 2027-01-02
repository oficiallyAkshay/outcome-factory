// GET /api/throughput: the figures the Home page shows, worked out by the engine from the board, its order, slots and blockers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { plan, pace, ratesOf, creditAhead, unitsAhead, expectedExtra, FIXED } from '../src/throughput.mjs';
import { lineProof } from '../src/plan-time.mjs';

const lanes = [{ id: 'a', slots: 1, off: false }, { id: 'b', slots: 1, off: false }];
const T = (id, o = {}) => ({ id, job: 'build', intent: 'open', stage: 'ready', blockers: [], rank: 0, ...o });
const run = (tickets, o = {}) => plan(tickets, {
  lanes, total: 2, hours: FIXED, route: t => t.lane, streamOf: t => t.lane, used: {}, before: (a, b) => b.rank - a.rank || a.id.localeCompare(b.id), ...o,
});

test('a wait across workstreams: the stream that waits shows its pause and the stream it waits for', () => {
  const p = run([T('x1', { lane: 'a' }), T('x2', { lane: 'a', blockers: ['y1'] }), T('y1', { lane: 'b' }), T('y0', { lane: 'b' }), T('y2', { lane: 'b', blockers: ['y0'], rank: -1 })]);
  const a = p.streams.find(s => s.id === 'a');
  assert.deepEqual(a.waits.map(w => w.after), ['b'], 'the pause names the stream it waits for');
  assert.ok(a.hours >= 0.68 - 1e-9, 'its second ticket starts only after the other stream ends its own');
});

test('a hold by a question: work behind an open question is added hours, not hours without the owner', () => {
  const p = run([T('q', { lane: 'a', job: 'owner' }), T('w1', { lane: 'a' }), T('w2', { lane: 'a', blockers: ['q'] })], { asking: new Set(['q']) });
  const a = p.streams.find(s => s.id === 'a');
  assert.equal(p.n, 1);
  assert.equal(p.freed, 0.34);
  assert.ok(a.add > 0, 'his answer adds hours');
  assert.deepEqual(a.holds.map(h => h.from), ['a'], 'the hold names the stream of the question');
});

test('a paused workstream shows what it would run on its own slots, and its work is parked', () => {
  const p = run([T('p1', { lane: 'a' }), T('p2', { lane: 'a' }), T('o1', { lane: 'b' })], { lanes: [{ id: 'a', slots: 1, off: true }, lanes[1]] });
  const a = p.streams[0];
  assert.equal(a.off, true);
  assert.equal(a.n, 2);
  assert.equal(a.hours, 0.68);
  assert.deepEqual(p.parked, { n: 2, hours: 0.68, paused: 0.68, stopped: 0 });
  assert.equal(p.n, 1, 'the paused work is not in the factory hours');
});

test('a ring of tickets holds itself: it is held for good, never played', () => {
  const p = run([T('r1', { lane: 'a', blockers: ['r2'] }), T('r2', { lane: 'a', blockers: ['r1'] }), T('ok', { lane: 'b' })]);
  assert.equal(p.n, 1);
  assert.equal(p.held, 2);
  assert.equal(p.heldBy.ring, 0.68);
});

test('an empty board answers zero everywhere', () => {
  const p = run([]);
  assert.equal(p.hours, 0);
  assert.equal(p.queued, 0);
  assert.deepEqual(p.streams.map(s => [s.n, s.hours, s.run.length]), [[0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(p.heldBy, {});
});

test('the machine total caps the slots of all streams, and a higher rank goes first', () => {
  const p = run([T('a1', { lane: 'a' }), T('b1', { lane: 'b', rank: 5 })], { total: 1 });
  assert.equal(p.hours, 0.68, 'one slot in total: the two run one after the other');
});

test('a finished ticket counts at the end of its last run, not at its later edit', () => {
  const now = 1_000_000_000_000, H = 36e5;
  const t = { id: 'd', job: 'build', stage: 'done', intent: 'closed', created: now - 100 * H, updated: now - 1 * H };
  const fin = new Map([['d', { ended: now - 30 * H, job: 'build' }]]);
  assert.equal(pace([t], fin, now).doneN, 0, 'edited an hour ago, finished 30 hours ago');
  assert.equal(pace([t], new Map(), now).doneN, 1, 'with no run it counts at updated');
});

test('rates come from the last days of finished work, and the fixed ones stay when there is too little', () => {
  const H = 36e5, runs = Array.from({ length: 6 }, (_, i) => ({ ticket: `t${i}`, job: 'build', started: 0, ended: 0.5 * H }));
  runs.push({ ticket: 'long', job: 'review', started: 0, ended: 30 * H }); // one review: too few, and a run is cut at 2 hours
  const r = ratesOf(runs, null);
  assert.equal(r.hours.build, 0.5);
  assert.equal(r.measured.build, true);
  assert.equal(r.hours.review, FIXED.review);
  assert.equal(r.measured.review, false);
  assert.equal(r.measured.units, false);
});

test('the credit reading uses the day a grant expires when the source knows it', () => {
  const now = 0, H = 36e5, key = o => ({ usd: 100, nextAt: now + 10 * 24 * H, ...o });
  const told = creditAhead({ keys: [key({ expiresAt: now + 5 * 24 * H })] }, now, 20 * 24);
  assert.equal(told.expires[0].at, 5 * 24, 'the told day');
  assert.equal(told.expires[0].told, true);
  const guessed = creditAhead({ keys: [key()] }, now, 20 * 24);
  assert.equal(guessed.expires[0].told, false);
  assert.equal(creditAhead({ keys: [] }, now), null);
});

test('units ahead: a refill and the hour nothing is left', () => {
  const now = 0, u = unitsAhead({ accounts: [{ left: 1, resetsAt: now + 48 * 36e5 }] }, [[0, 10]], 0.57, now, 100);
  assert.ok(u.out > 1 && u.out < 2.5);
  assert.equal(u.refills.length, 1);
});

test('GET /api/throughput answers in under 200 ms and 50 KB on a board of 5,000 tickets, and the stream says when it changed', async () => {
  const db = open(':memory:');
  for (let g = 0; g < 100; g++) {
    db.upsertTicket({ id: `G${g}`, source: 't', title: `Outcome ${g}`, intent: g % 10 === 0 ? 'closed' : 'open', job: 'review', labels: [`stream:${g % 2 ? 'a' : 'b'}`], created: Date.now() });
    for (let i = 0; i < 49; i++) db.upsertTicket({ id: `G${g}-${i}`, source: 't', title: 't', intent: 'open', job: i % 7 === 6 ? 'review' : 'build', parent: `G${g}`, outcome: `G${g}`, blockers: i ? [`G${g}-${i - 1}`] : [], rank: i, created: Date.now() });
  }
  const srv = createApi(db, { lanes: [{ id: 'a', key: 'repo', values: [], slots: 2 }, { id: 'b', key: 'repo', values: [], slots: 1 }, { id: 'rest', catchAll: true, slots: 0 }], slots: 3 }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await (await fetch(`${base}/api/throughput`)).text(); // the first read builds the board memo, as every board read does
    // The read is timed 5 times and its quickest counts: a stall of a shared runner hits one read, a slow route hits all five.
    let res, text, ms = Infinity;
    for (let k = 0; k < 5; k++) { const t0 = performance.now(); res = await fetch(`${base}/api/throughput`); text = await res.text(); ms = Math.min(ms, performance.now() - t0); }
    assert.equal(res.status, 200);
    assert.ok(Buffer.byteLength(text) < 50_000, `${Buffer.byteLength(text)} bytes`);
    assert.ok(ms < 200, `${ms} ms`);
    const body = JSON.parse(text);
    assert.deepEqual(body.streams.map(s => s.id), ['a', 'b', 'rest']);
    assert.equal(body.factory.selfFiled.hours, 168); assert.ok(Array.isArray(body.factory.finishedOutcomes));
    assert.ok(body.factory.hours > 0 && body.factory.queued > 0);
    assert.ok(body.factory.pace.hours === 24);
    // the stream tells when the throughput moved
    const ac = new AbortController(), s = await fetch(`${base}/api/stream`, { signal: ac.signal }), rd = s.body.getReader(), dec = new TextDecoder();
    let seen = '';
    db.upsertTicket({ id: 'G1-0', source: 't', title: 'moved', intent: 'closed', job: 'build', parent: 'G1', outcome: 'G1', blockers: [], rank: 0 });
    for (let i = 0; i < 20 && !seen.includes('event: throughput'); i++) seen += dec.decode((await rd.read()).value ?? new Uint8Array());
    ac.abort();
    assert.ok(seen.includes('event: throughput'), seen);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test('filedWhileJudging counts a fix filed under a review run, and finishedOutcomes gives lines and the last run end', async () => {
  const { filedWhileJudging, finishedOutcomes } = await import('../src/throughput.mjs');
  const now = 10 * 36e5, eng = { roles: ['engine'] };
  const tickets = [
    { id: 'O', parent: 'P', created: 0, job: 'review', stage: 'done', updated: now - 1000 },
    { id: 'A', parent: 'O', created: 100, job: 'build', stage: 'ready', intent: 'open', ...eng },
    { id: 'B', parent: 'O', created: 200, job: 'build', stage: 'done', intent: 'open', ...eng, title: 'Build what X-1 left undone' },
    { id: 'C', parent: 'O', created: 90_000_000, job: 'build', stage: 'done', intent: 'open', ...eng },
  ];
  const out = filedWhileJudging(tickets, [[50, 150, 'O', 'review']], now);
  assert.deepEqual(out, { review: 0.34, proof: 0, open: 0.34, n: 1, hours: 168 });
  const f = finishedOutcomes(tickets, now, id => (id === 'O' ? 777 : null), () => 3);
  assert.deepEqual(f, [{ id: 'O', lines: 3, ended: 777 }]);
});

// The Home page's own plan (its homePlan, run on this same board) gave these figures: the engine's plan holds the same ones.
test('expected work, a proof and an outcome that waits on another give the figures the page plays', () => {
  const now = Date.UTC(2026, 11, 29, 12), ln = (line, o = {}) => ({ line, state: 'open', text: `line ${line}`, ...o });
  const event = { trigger: { type: 'event' }, window: { count: 3, unit: 'hours' } }, clock = { type: 'clock', every: 2, unit: 'hours' };
  const head = (id, o) => T(id, { job: 'review', created: 1, title: id, ...o });
  const rows = [
    head('O3', { lane: 'a', rank: 5, lines: [ln(1, { proof: clock, at: now - 36e5 }), ln(2, { proof: event, mark: { state: 'waiting' } })] }),
    T('K9', { lane: 'a', parent: 'O3', stage: 'done', line: 1, rank: 5, created: 2 }),
    head('O4', { lane: 'b', rank: 4, blockers: ['O3'], lines: [ln(1)] }), // an outcome that waits on another outcome
    T('K4', { lane: 'b', parent: 'O4', line: 1, rank: 4, created: 4 }),
    T('Q', { lane: 'b', parent: 'O4', job: 'owner', rank: 4, created: 4 }),
    T('K5', { lane: 'b', parent: 'O4', line: 1, rank: 3, blockers: ['Q'], created: 5 }),
  ];
  const p = run(rows, { asking: new Set(['Q']), each: 0.5, now });
  const [a, b] = p.streams;
  assert.deepEqual([p.hours, p.dry, p.work, p.freed, p.freedMore, p.n, p.open], [3.34, 0, 0.34, 0.57, 0.5, 1, 3]);
  assert.deepEqual(p.spans, [[0, 0.5], [0.5, 1], [3, 3.34]], 'the expected work of both lines of the first outcome runs first');
  assert.deepEqual([a.more, a.lines, a.run, a.soon], [1, 2, [[0, 1]], [[0, 1, 1]]], 'its stretch is expected work');
  assert.deepEqual(a.waits.map(w => [w.from, w.to, w.proof.id, w.proof.line]), [[1, 3, 'O3', 'line 2']], 'a wait for the proof of a line');
  assert.deepEqual(b.waits.map(w => [w.from, w.to, w.proof.id]), [[0, 3, 'O3']], 'the held outcome waits for the proof of the outcome it waits on');
  assert.deepEqual([b.n, b.work, b.hours, b.add, b.filed], [1, 0.34, 3.34, 1.07, [[3, 3.34, 1, 0.34]]]);
  assert.deepEqual(b.holds, [{ from: 'b', work: 1.07, hours: 1.07 }], 'the answer frees the held ticket and its expected line');
  assert.equal(run(rows, { asking: new Set(['Q']), each: 0, now }).queued, 0.91, 'with no expected work only the filed tickets count');
  assert.equal(p.queued, 2.41, 'queued counts filed and expected work');
});

test('a proof that must hold a year or more is no wait in the plan, before its hold starts and while it runs', () => {
  const now = Date.UTC(2027, 0, 2, 12), line = (count, mark) => ({ state: 'open', at: now, mark, proof: { trigger: { type: 'clock', every: 2, unit: 'hours' }, window: { count, unit: 'days' } } });
  const running = { state: 'waiting', reason: 'held since 4:10 PM on 1 Jan, until 4:10 PM on 29 Dec 2036' };
  assert.deepEqual([lineProof(line(3650), now, false), lineProof(line(3650), now, true), lineProof(line(3650, running), now, false)], [{ after: 0 }, { after: 0 }, { after: 0 }]);
  assert.deepEqual(lineProof(line(3), now, false), { at: 74 }, 'a short hold still counts');
});

test('the expected work of a line is the later tickets of the outcomes finished, per line', () => {
  const now = 1e10, done = (i, extra) => [{ id: `D${i}`, stage: 'done', intent: 'open', job: 'review' },
    { id: `D${i}a`, parent: `D${i}`, job: 'build', created: 1 }, ...extra.map(j => ({ id: `D${i}x${j}`, parent: `D${i}`, job: 'build', created: 1 + 2 * 36e5 + j })), { id: `D${i}c`, parent: `D${i}`, job: 'build', created: 1 + 2 * 36e5, intent: 'cancelled' }];
  const tickets = [...Array(10).keys()].flatMap(i => done(i, [1, 2])), facts = new Map([...Array(10).keys()].map(i => [`D${i}`, { lines: 2, ended: now }]));
  assert.deepEqual(expectedExtra(tickets, facts, now, { ticketHours: 0.34 }), { perLine: 1, outcomes: 10 });
  assert.equal(expectedExtra(tickets.slice(0, 20), facts, now, { ticketHours: 0.34 }), null, 'too few outcomes: no estimate');
});
