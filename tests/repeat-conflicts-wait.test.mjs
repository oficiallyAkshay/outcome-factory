// A pull request that conflicts with main again after a round that settled its conflict waits for one of a few repair places of its
// repository (src/merge-turn.mjs repairTurn). A first conflict, an urgent ticket and another repository never wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { REPAIRS_AT_ONCE } from '../src/merge-turn.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 20 }];
async function board(count, { priority = {}, repo = () => 'r' } = {}) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => (t += 1) }), prs = {}, rounds = [];
  const hub = { slug: 'o/r', pr: async n => prs[n], checks: async () => ({}), prStates: async ns => ns.map(number => ({ number, closed: false, failed: false, clash: null, conflict: prs[number].conflicting, signature: JSON.stringify([prs[number].head, prs[number].conflicting, prs[number].state]) })) };
  const { waits } = builtins({ github: hub });
  const numberOf = id => 100 + Number(id.split('-')[1]);
  const code = {
    opened: ({ db, run, ticket }) => { db.setPr(run, numberOf(ticket.id)); return true; },
    // The round that settles a conflict: it pushes a new head.
    fix: ({ ticket }) => { const p = prs[numberOf(ticket.id)]; if (p.conflicting) { rounds.push(ticket.id); p.conflicting = false; p.head += '+'; } return true; },
  };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'make', kind: 'code', run: 'fix' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make' }] } };
  const c = createController(db, { lanes, slots: 20, runbooks, code, waits, adapters: { github: hub } });
  const ids = Array.from({ length: count }, (_, i) => `A-${i + 1}`);
  ids.forEach(id => { prs[numberOf(id)] = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['gate'], cancelled: [] }, branch: 'b', head: id }; });
  for (const id of ids) db.upsertTicket({ id, source: 'test', job: 'ship', outcome: id, intent: 'open', repo: repo(id), priority: priority[id] ?? 0 });
  const pass = async (n = 8) => { for (let i = 0; i < n; i++) { t += 61_000; await c.tick(); await c.settle(); } };
  const conflict = async (...who) => { rounds.length = 0; for (const id of who) prs[numberOf(id)].conflicting = true; await pass(); return [...rounds].sort(); };
  await pass(3);
  return { db, prs, ids, pass, conflict, rounds, pr: id => prs[numberOf(id)], on: id => db.waitingStep(db.runsOf(id).at(-1).id)?.output?.said?.on, why: id => explainer(db, layoutOf(lanes, 20, []))(db.ticket(id)) };
}

test('every first conflict is repaired at once; of five in conflict again only a few are, and a merge lets the next one go', async () => {
  const s = await board(5);
  assert.deepEqual(await s.conflict(...s.ids), s.ids, 'the first round of each');
  assert.equal((await s.conflict(...s.ids)).length, REPAIRS_AT_ONCE);
  const wait = s.ids.filter(id => s.pr(id).conflicting), busy = s.ids.filter(id => !s.pr(id).conflicting);
  assert.deepEqual(wait.map(s.on), ['repair', 'repair']);
  assert.match(s.why(wait[0]), /conflicts with main again: pull request 10\d is repaired when fewer others are/);
  s.rounds.length = 0;
  await s.pass();
  assert.deepEqual(s.rounds, [], 'while the places are taken nothing starts');
  s.pr(busy[0]).state = 'merged';
  await s.pass();
  assert.equal(s.rounds.length, 1, 'one place, one round');
  for (const id of busy.slice(1)) s.pr(id).state = 'merged';
  await s.pass();
  assert.deepEqual(s.ids.filter(id => s.pr(id).conflicting), [], 'each one gets its round');
});

test('one that conflicts no more goes on with no round, and an urgent ticket and another repository never wait', async () => {
  const s = await board(6, { priority: { 'A-6': 1 }, repo: id => (id === 'A-5' ? 'other' : 'r') });
  await s.conflict(...s.ids);
  assert.deepEqual(await s.conflict(...s.ids), ['A-1', 'A-2', 'A-3', 'A-5', 'A-6']);
  assert.equal(s.on('A-4'), 'repair');
  s.rounds.length = 0;
  s.pr('A-4').conflicting = false;
  await s.pass();
  assert.deepEqual([s.rounds.length, s.on('A-4')], [0, 'checks']);
});
