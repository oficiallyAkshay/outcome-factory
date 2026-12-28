// A failed check whose rerun the write pace holds: the run keeps waiting on its wait step with a next time, and the rerun goes out once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';

const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] };

test('a red check whose rerun is held by the write pace leaves a next time on the waiting step, then reruns once', async () => {
  let t = 1_800_000_000_000, held = true;
  const db = open(':memory:', { now: () => t }), reruns = [], at = t + 120_000;
  const hub = { slug: 'o/r', findPr: async () => ({ number: 7 }), prState: async () => 'open',
    pr: async () => ({ state: 'open', conflicting: false, behind: false, branch: 'b', head: 'h1', checks: { failing: ['gate'], pending: [], cancelled: [] } }),
    checks: async () => { throw Object.assign(new Error('Actions budget used up'), { budget: true }); },
    rerunFailed: async n => { if (held) throw Object.assign(new Error('GitHub writes go out at the engine pace'), { retryAt: at, github: true }); reruns.push(n); },
    changed: async () => true, localHead: async () => null, branchFacts: async () => ({ tip: null, prs: [] }), failedTests: async () => [], failedLog: async () => '', deleteBranch: async () => {} };
  const adapters = { github: hub, agent: { run: async () => 'built' } };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'b', intent: 'open', repo: 'r' });
  const go = () => runJob(db, { run: 'r', runbook, ticket: db.ticket('T-1'), waits: builtins(adapters).waits, adapters }).catch(e => ({ error: e.message }));
  const now = () => db.step('r', 'b/merged');
  await go();
  assert.equal(now()?.state, 'waiting');
  assert.ok(now().output.until.at > t, 'a next time is stored');
  assert.equal(db.step('r', 'b/build')?.state, 'done');
  t += 16 * 60_000; // the pace holds the rerun: no rerun goes out, the step keeps a next time
  await go();
  assert.deepEqual(reruns, []);
  assert.equal(now()?.state, 'waiting');
  assert.ok(now().output.until.at > t, 'a next time is stored after the held write');
  held = false; t += 16 * 60_000;
  await go();
  assert.deepEqual(reruns, [7], 'the failed jobs run again once');
  assert.equal(now()?.state, 'waiting');
  assert.equal(db.step('r', 'b/build')?.state, 'done', 'the done step is untouched');
});
