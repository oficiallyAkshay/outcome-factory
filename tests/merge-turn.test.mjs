// Pull requests of one repository take turns to be brought up to date: only the one with the turn is updated, urgent first, then the
// longest armed; a pull request that fails or conflicts gives up its turn; the card names the pull request in front.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 5 }];
const turn = async c => { await c.tick(); await c.settle(); };

function setup(ids, { priority = {} } = {}) {
  let t = 1000;
  const db = open(':memory:', { now: () => (t += 10) });
  const prs = {}, updated = [];
  const later = () => { t += 61000; };
  ids.forEach((id, i) => { prs[100 + i] = { state: 'open', conflicting: false, behind: true, checks: { failing: [], pending: [], cancelled: [] }, branch: `b${i}`, head: `h${i}` }; });
  const github = { pr: async n => prs[n], checks: async () => ({}), updateBranch: async n => { updated.push(n); } };
  const { waits } = builtins({ github });
  const code = { opened: ({ db, run, ticket }) => { db.setPr(run, 100 + ids.indexOf(ticket.id)); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 5, runbooks, code, waits });
  for (const id of ids) db.upsertTicket({ id, source: 'test', job: 'ship', outcome: id, intent: 'open', repo: 'r', priority: priority[id] ?? 0 });
  return { db, c, prs, updated, why: id => explainer(db, layoutOf(lanes, 5, []))(db.ticket(id)),
    later,
    event: (db, id, type) => db.addEvent({ key: `e:${id}:${type}:${t += 1}`, source: 'github', type, ticket: id, payload: {} }) };
}

test('of three armed pull requests behind main, only the one with the turn is brought up to date, then the next after its merge', async () => {
  const s = setup(['A-1', 'A-2', 'A-3']);
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  // the update starts its checks again; the others did not move
  s.prs[100].behind = false;
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  s.prs[100].state = 'merged';
  s.event(s.db, 'A-1', 'check.finished');
  await turn(s.c);
  await turn(s.c);
  assert.deepEqual(s.updated, [100, 101]);
});

test('an urgent ticket gets the next turn before one that has waited longer', async () => {
  const s = setup(['A-1', 'A-2', 'A-3'], { priority: { 'A-3': 1 } });
  await turn(s.c);
  assert.deepEqual(s.updated, [102]);
});

test('a pull request that conflicts gives up its turn and the next one goes on', async () => {
  const s = setup(['A-1', 'A-2']);
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  s.prs[100].conflicting = true;
  s.event(s.db, 'A-1', 'check.finished');
  s.later();
  await turn(s.c);
  await turn(s.c);
  assert.deepEqual(s.updated, [100, 101]);
});

test('a pull request whose checks fail gives up its turn', async () => {
  const s = setup(['A-1', 'A-2']);
  await turn(s.c);
  s.prs[100].behind = false;
  s.prs[100].checks.failing = ['test'];
  s.event(s.db, 'A-1', 'check.finished');
  s.later();
  await turn(s.c);
  await turn(s.c);
  assert.deepEqual(s.updated, [100, 101]);
});

test('the card names the pull request in front', async () => {
  const s = setup(['A-1', 'A-2']);
  await turn(s.c);
  assert.equal(s.why('A-2'), 'waits for pull request 100 to merge first, then pull request 101 is brought up to date');
});
