import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plan, isReady, explain, blockerCycles, laneFor } from '../src/router.mjs';
import { ask } from '../src/questions.mjs';
import { createApi } from '../src/api.mjs';

const clock = (start = 1000) => { let t = start; const f = () => ++t; f.jump = ms => (t += ms); return f; };
const fresh = () => open(':memory:', { now: clock() });
const T = (id, o = {}) => ({ id, source: 'test', job: 'build', outcome: 'a', ...o });
const ALL = [{ id: 'all', min: 0, max: 9, rank: 1 }];

test('explain names the open blocker', () => {
  const db = fresh();
  db.upsertTicket(T('b')); db.upsertTicket(T('a', { blockers: ['b'] }));
  assert.equal(explain(db, 'a', ALL, 1), 'blocker b is open');
});

test('explain names the open question round', () => {
  const db = fresh();
  db.upsertTicket(T('a'));
  ask(db, 'a', { text: 'which?' });
  db.addEntry({ ticket: 'a', kind: 'answer', round: 1, body: { text: 'this' } });
  ask(db, 'a', { text: 'and?' });
  db.setStage('a', 'ready');
  assert.equal(explain(db, 'a', ALL, 1), 'question round 2 is open');
});

test('explain says when no lane accepts the ticket', () => {
  const db = fresh();
  db.upsertTicket(T('a', { outcome: 'z' }));
  assert.equal(explain(db, 'a', [{ id: 'x', outcomes: ['a'], min: 0, max: 1, rank: 1 }], 1), 'no lane accepts it');
});

test('explain says when the ticket has no job', () => {
  const db = fresh();
  db.upsertTicket(T('a', { job: null }));
  assert.equal(explain(db, 'a', ALL, 1), 'no job is set');
});

test('explain says when the lane is full', () => {
  const db = fresh();
  db.upsertTicket(T('r')); db.upsertTicket(T('a'));
  db.startRun({ id: 'r#1', ticket: 'r', job: 'build', lane: 'all' }); db.setStage('r', 'running');
  assert.equal(explain(db, 'a', [{ id: 'all', min: 0, max: 1, rank: 1 }], 5), 'lane all is full (1 of 1 running)');
});

test('explain says a picked ticket starts next, and a later one waits its turn', () => {
  const db = fresh();
  db.upsertTicket(T('a', { rank: 2 })); db.upsertTicket(T('b', { rank: 1 }));
  assert.equal(explain(db, 'a', ALL, 1), 'starts next in lane all');
  assert.equal(explain(db, 'b', ALL, 1), 'waits for a free slot (1 of 1 slots in use or planned)');
});

test('explain says a missing ticket is missing', () => {
  assert.equal(explain(fresh(), 'nope', ALL, 1), 'no ticket nope');
});

test('a blocker cycle is reported and never loops', () => {
  const db = fresh();
  db.upsertTicket(T('a', { blockers: ['b'] })); db.upsertTicket(T('b', { blockers: ['c'] })); db.upsertTicket(T('c', { blockers: ['a'] }));
  db.upsertTicket(T('d', { blockers: ['a'] }));
  const cycles = blockerCycles(db);
  assert.equal(cycles.length, 1);
  assert.deepEqual([...cycles[0]].sort(), ['a', 'b', 'c']);
  assert.deepEqual(plan(db, ALL, 5), []);
  assert.match(explain(db, 'a', ALL, 1), /^blocker cycle: a → b → c → a$/);
  assert.equal(explain(db, 'd', ALL, 1), 'blocker a is open');
});

test('a ticket ready for longer than the set time gains rank', () => {
  const now = clock();
  const db = open(':memory:', { now });
  const lanes = [{ id: 'all', min: 0, max: 9, rank: 1, aging: { after: 1000, boost: 1 } }];
  db.upsertTicket(T('old', { rank: 0 }));
  now.jump(5000);
  db.upsertTicket(T('new', { rank: 3 }));
  // old has waited 5 periods: rank 0 + 5 beats new at 3.
  assert.equal(plan(db, lanes, 1)[0].ticket.id, 'old');
  // Without aging, rank wins.
  assert.equal(plan(db, [{ id: 'all', min: 0, max: 9, rank: 1 }], 1)[0].ticket.id, 'new');
});

test('aging counts from when the ticket became ready, not when it was made', () => {
  const now = clock();
  const db = open(':memory:', { now });
  const lanes = [{ id: 'all', min: 0, max: 9, rank: 1, aging: { after: 1000, boost: 1 } }];
  db.upsertTicket(T('blk'));
  db.upsertTicket(T('old', { rank: 0, blockers: ['blk'] }));
  now.jump(5000);
  db.upsertTicket(T('new', { rank: 3 }));
  db.setStage('blk', 'done');
  // old became ready just now, so it has not aged: new keeps the slot.
  assert.equal(plan(db, lanes, 1)[0].ticket.id, 'new');
});

test('a lane caps how many tickets of one outcome run at once', () => {
  const db = fresh();
  const lanes = [{ id: 'all', min: 0, max: 9, rank: 1, outcomeMax: 1 }];
  db.upsertTicket(T('a1', { rank: 3 })); db.upsertTicket(T('a2', { rank: 2 })); db.upsertTicket(T('b1', { outcome: 'b', rank: 1 }));
  assert.deepEqual(plan(db, lanes, 3).map(p => p.ticket.id), ['a1', 'b1']);
  db.startRun({ id: 'a1#1', ticket: 'a1', job: 'build', lane: 'all' }); db.setStage('a1', 'running');
  assert.equal(explain(db, 'a2', lanes, 3), 'outcome a is at its cap in lane all (1 of 1 running)');
});

test('the lane schema takes outcomeMax and aging', async () => {
  const { check, SCHEMAS } = await import('../src/schema.mjs');
  assert.deepEqual(check(SCHEMAS.lane, { id: 'l', min: 0, max: 1, rank: 1, outcomeMax: 1, aging: { after: 1000, boost: 1 } }), []);
  assert.deepEqual(check(SCHEMAS.lane, { id: 'l', min: 0, max: 1, rank: 1, outcomeMax: { a: 2 } }), []);
  assert.ok(check(SCHEMAS.lane, { id: 'l', min: 0, max: 1, rank: 1, aging: { after: 0 } }).length > 0);
});

test('a lane can cap one named outcome', () => {
  const db = fresh();
  const lanes = [{ id: 'all', min: 0, max: 9, rank: 1, outcomeMax: { a: 2 } }];
  for (const i of [1, 2, 3]) db.upsertTicket(T(`a${i}`, { rank: 9 - i }));
  db.upsertTicket(T('b1', { outcome: 'b' })); db.upsertTicket(T('b2', { outcome: 'b' }));
  assert.deepEqual(plan(db, lanes, 9).map(p => p.ticket.id).sort(), ['a1', 'a2', 'b1', 'b2']);
});

test('GET /api/tickets/:id/why returns the plain reason', async () => {
  const db = fresh();
  db.upsertTicket(T('b')); db.upsertTicket(T('a', { blockers: ['b'] }));
  const srv = createApi(db, { lanes: ALL, slots: 1 }).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/a/why`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ticket: 'a', why: 'blocker b is open' });
  } finally { srv.close(); }
});

// Property test: random graphs, lanes and runs; the plan keeps every invariant.
const rng = seed => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
test('random graphs keep the router invariants', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed);
    const pick = a => a[Math.floor(r() * a.length)];
    const now = clock();
    const db = open(':memory:', { now });
    const outcomes = ['a', 'b', 'c'];
    const lanes = Array.from({ length: 1 + Math.floor(r() * 3) }, (_, i) => {
      const min = Math.floor(r() * 2), max = min + Math.floor(r() * 3);
      const l = { id: `L${i}`, min, max, rank: Math.floor(r() * 5) };
      if (r() < 0.5) l.outcomes = outcomes.filter(() => r() < 0.6);
      if (r() < 0.3) l.outcomeMax = 1 + Math.floor(r() * 2);
      if (r() < 0.3) l.aging = { after: 100, boost: 1 };
      return l;
    });
    const n = 2 + Math.floor(r() * 12);
    const ids = Array.from({ length: n }, (_, i) => `t${i}`);
    for (const id of ids) {
      const blockers = ids.filter(o => o !== id && r() < 0.15);
      db.upsertTicket(T(id, { outcome: pick(outcomes), rank: Math.floor(r() * 4), blockers, job: r() < 0.9 ? 'build' : null, stage: pick(['new', 'ready', 'ready', 'done', 'waiting']) }));
      now.jump(Math.floor(r() * 300));
    }
    for (const id of ids) if (r() < 0.15 && db.ticket(id).stage !== 'done') {
      const t = db.ticket(id); const lane = laneFor(lanes, t);
      if (lane) { db.startRun({ id: `${id}#r`, ticket: id, job: 'build', lane }); db.setStage(id, 'running'); }
    }
    const slots = Math.floor(r() * 6);
    const picks = plan(db, lanes, slots);
    const running = db.runs(`state='running'`);
    const ctx = `seed ${seed}`;
    // At most the free slots, no ticket twice, every pick ready and in its own lane.
    assert.ok(picks.length <= Math.max(0, slots - running.length), ctx);
    assert.equal(new Set(picks.map(p => p.ticket.id)).size, picks.length, ctx);
    for (const p of picks) {
      assert.ok(isReady(db, db.ticket(p.ticket.id)), ctx);
      assert.equal(laneFor(lanes, p.ticket), p.lane, ctx);
    }
    // No lane over its maximum, no outcome over its cap.
    const used = {}, usedO = {};
    for (const x of [...running.map(x => ({ lane: x.lane, outcome: db.ticket(x.ticket).outcome })), ...picks.map(p => ({ lane: p.lane, outcome: p.ticket.outcome }))]) {
      used[x.lane] = (used[x.lane] ?? 0) + 1;
      const k = `${x.lane}/${x.outcome}`; usedO[k] = (usedO[k] ?? 0) + 1;
    }
    const newIn = {};
    for (const p of picks) newIn[p.lane] = (newIn[p.lane] ?? 0) + 1;
    for (const l of lanes) {
      if (newIn[l.id]) assert.ok(used[l.id] <= l.max, ctx);
      if (typeof l.outcomeMax === 'number') for (const o of outcomes) if (picks.some(p => p.lane === l.id && p.ticket.outcome === o)) assert.ok(usedO[`${l.id}/${o}`] <= l.outcomeMax, ctx);
    }
    // A lane below its minimum is served before any lane at or above it.
    const seen = { ...Object.fromEntries(lanes.map(l => [l.id, running.filter(x => x.lane === l.id).length])) };
    let filledAbove = false;
    for (const p of picks) {
      const l = lanes.find(x => x.id === p.lane);
      const under = seen[l.id] < l.min;
      if (!under) filledAbove = true;
      else assert.ok(!filledAbove, `${ctx}: a lane below its minimum came after one above it`);
      seen[l.id]++;
    }
    // Work conserving: if a slot stays free, no ready ticket could take it.
    const pickedIds = new Set(picks.map(p => p.ticket.id));
    const freeLeft = slots - running.length - picks.length;
    for (const id of ids) {
      const t = db.ticket(id);
      const why = explain(db, id, lanes, slots);
      assert.equal(typeof why, 'string', ctx);
      assert.ok(why.length > 0, ctx);
      if (pickedIds.has(id)) assert.match(why, /^starts next in lane /, ctx);
      else if (isReady(db, t) && freeLeft > 0) assert.match(why, /^(no lane accepts it|lane .* is full|outcome .* is at its cap)/, `${ctx}: ${id} ${why}`);
    }
    // Every ticket in a cycle is never ready and never picked.
    for (const c of blockerCycles(db)) for (const id of c) {
      assert.ok(!pickedIds.has(id), ctx);
      assert.notEqual(db.ticket(id).stage, 'done', ctx);
      assert.equal(isReady(db, db.ticket(id)), false, ctx);
    }
    db.close();
  }
});

test('a run that only re-checks its wait holds no slot, and a run that works does', () => {
  const db = fresh();
  db.upsertTicket(T('w', { stage: 'waiting' })); db.upsertTicket(T('x')); db.upsertTicket(T('y'));
  // The controller marks a waiting run running while its job checks the wait; the wait step stays 'waiting'.
  db.startRun({ id: 'w#1', ticket: 'w', job: 'build', ttl: 1000 });
  db.setStep('w#1', 'build/make', 'done', 'ok');
  db.setStep('w#1', 'build/merged', 'waiting');
  assert.deepEqual(plan(db, ALL, 1).map(p => p.ticket.id), ['x']);
  // Once the wait has passed and a later step works, the run holds its slot again.
  db.setStep('w#1', 'build/merged', 'done', true);
  assert.deepEqual(plan(db, ALL, 1), []);
});
