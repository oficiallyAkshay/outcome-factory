// The engine stops after a check finished and before the run reacted: after the restart the next look reads the pull request again and wakes the run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const turn = async c => { await c.tick(); await c.settle(); };

test('a check that finished while the engine was stopped wakes the waiting run on the first look after the restart', async () => {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t });
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' };
  const hub = { slug: 'o/r', pr: async () => ({ ...pr }), prState: async () => pr.state, checks: async () => ({}), findPr: async () => ({ number: 7 }), changed: async () => true,
    localHead: async () => null, branchFacts: async () => ({ tip: null, prs: [] }), failedTests: async () => [], failedLog: async () => '', deleteBranch: async () => {} };
  const { waits } = builtins({ github: hub });
  const code = { opened: ({ db, run }) => { db.setPr(run, 7); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const start = () => createController(db, { lanes, slots: 2, runbooks, code, waits, adapters: { github: hub } });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open', repo: 'r' });
  const first = start();
  for (let i = 0; i < 3; i++) await turn(first);
  const run = () => db.runsOf('A-1').at(-1), step = () => db.step(run().id, 'ship/merged');
  assert.equal(step().output?.said?.on, 'checks', 'the run waits for checks');
  // The check fails and its event is stored; the engine stops before it reacts (the first controller never ticks again).
  pr.checks = { failing: ['test'], pending: [], cancelled: [] }; t += 60_000;
  db.addEvent({ key: 'ci1', source: 'github', type: 'check.finished', ticket: 'A-1', payload: { repo: 'o/r', prs: [7], sha: 'h' } });
  const second = start();
  for (let i = 0; i < 4; i++) await turn(second);
  const now = db.runsOf('A-1').at(-1), s = db.step(now.id, 'ship/merged');
  assert.notEqual(s?.output?.said?.on, 'checks', 'the wait no longer says checks');
});
