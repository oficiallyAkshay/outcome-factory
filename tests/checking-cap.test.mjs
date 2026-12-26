// Runs that only re-check a wait start a job process each. One merge woke about 60 of them at once and filled the memory, so at most
// MAX_CHECKING of them run together; the rest stay in line and start as one ends. A repair of a red main goes first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController, LOOKS_AT_ONCE as MAX_CHECKING } from '../src/controller.mjs';
import { REPAIR_ROLE } from '../src/main-red.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 80 }];
const turn = async c => { await c.tick(); await c.settle(); };

function world(count) {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const state = { now: 0, max: 0, order: [], gate: null };
  const check = Object.assign(async ctx => {
    if (ctx.db.kv(`woke:${ctx.ticket.id}`) === null) return false;
    state.now++; state.max = Math.max(state.max, state.now); state.order.push(ctx.ticket.id);
    await state.gate;
    state.now--;
    return true;
  }, { wake: ['pr.merged'] });
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'merged', kind: 'wait', until: 'test.check' }] }, work: { id: 'work', steps: [{ id: 'flaky', kind: 'code', run: 'flaky' }] } };
  state.tries = 0;
  const code = { flaky: () => { if (++state.tries === 1) throw Object.assign(new Error('a fault that passes'), { kind: 'transient' }); return true; } };
  for (let i = 1; i <= count; i++) db.upsertTicket({ id: `A-${i}`, source: 'test', job: 'ship', outcome: `A-${i}`, intent: 'open', repo: 'r' });
  db.upsertTicket({ id: 'W-1', source: 'test', job: 'work', outcome: 'W-1', intent: 'open', repo: 'r' });
  db.upsertTicket({ id: 'B-1', source: 'test', job: 'other', outcome: 'B-1', intent: 'open', repo: 'r' });
  const c = createController(db, { lanes, slots: 80, runbooks, code, waits: { 'test.check': check }, adapters: {} });
  // The pull request of each waiting ticket says that it merged: each wait ends at its own event.
  const wake = () => { for (let i = 1; i <= count; i++) db.addEvent({ key: `e${i}`, source: 'engine', type: 'pr.merged', ticket: `A-${i}`, payload: { number: i } }, { handled: true }); };
  return { db, c, state, wake, later: ms => { t += ms; }, settle: async () => { for (let i = 0; i < 4; i++) await turn(c); } };
}

test('one event wakes 60 waiting runs and never more than the cap check together, all 60 are checked', async () => {
  const w = world(60);
  await w.settle();
  for (let i = 1; i <= 60; i++) w.db.kv(`woke:A-${i}`, '1');
  let release; w.state.gate = new Promise(ok => { release = ok; });
  w.later(60_000);
  w.wake();
  for (let i = 0; i < 3; i++) { await w.c.tick(); await new Promise(ok => setTimeout(ok, 20)); } // settle would wait for the held checks
  assert.equal(w.state.now, MAX_CHECKING);
  release();
  for (let i = 0; i < 30; i++) { w.later(30_000); await turn(w.c); }
  assert.ok(w.state.max <= MAX_CHECKING, `at most ${MAX_CHECKING} together, saw ${w.state.max}`);
  assert.equal(new Set(w.state.order).size, 60);
});

test('a repair of a red main is checked first, and a run going back into a slot starts while the line is full', async () => {
  const w = world(30);
  await w.settle();
  assert.equal(w.state.tries, 1, 'the work step failed once and waits');
  for (let i = 1; i <= 30; i++) w.db.kv(`woke:A-${i}`, '1');
  w.db.upsertTicket({ id: 'A-30', source: 'test', roles: [REPAIR_ROLE] });
  let release; w.state.gate = new Promise(ok => { release = ok; });
  w.later(120_000);
  w.wake();
  for (let i = 0; i < 3; i++) { await w.c.tick(); await new Promise(ok => setTimeout(ok, 20)); }
  assert.equal(w.state.now, MAX_CHECKING, 'the line is full');
  assert.equal(w.state.order[0], 'A-30', 'the repair is checked first');
  assert.equal(w.state.tries, 2, 'the run going back to work started with the line full');
  release();
});
