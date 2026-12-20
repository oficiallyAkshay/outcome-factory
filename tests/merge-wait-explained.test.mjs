// A ticket whose run waits at the merged step names its pull request and what it waits for: the checks while they run, the
// merge once they pass. Live, two such cards read "stage is waiting" while their checks ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
const turn = async c => { await c.tick(); await c.settle(); };

test('a run waiting at the merged step says which pull request and whether it waits for checks or the merge', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' };
  const { waits } = builtins({ github: { pr: async () => pr, checks: async () => ({}) } });
  const code = { opened: ({ db, run }) => { db.setPr(run, 78); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 1, runbooks, code, waits });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open' });
  await turn(c);
  const why = () => explainer(db, layoutOf(lanes, 1, []))(db.ticket('A-1'));
  assert.equal(db.ticket('A-1').stage, 'waiting');
  assert.equal(why(), 'waits for checks on pull request 78');

  pr.checks.pending = [];
  db.addEvent({ key: 'c1', source: 'github', type: 'check.finished', ticket: 'A-1', payload: {} });
  await turn(c);
  assert.equal(db.ticket('A-1').stage, 'waiting');
  assert.equal(why(), 'waits for pull request 78 to merge');
});
