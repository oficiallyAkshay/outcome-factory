// A failed-check rerun is spent only when the gh call succeeds: a call that fails leaves the one rerun for the next pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

test('a rerun whose call failed is tried again, not turned into an agent round', async () => {
  const db = open(':memory:');
  let rounds = 0, fail = true;
  const reruns = [];
  const adapters = { agent: { run: async () => { rounds++; return 'built'; } }, github: { rerunFailed: async n => { if (fail) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }); reruns.push(n); } } };
  const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'build', maxRedo: 5 }] };
  const waits = { c: () => { throw Object.assign(new Error('checks failed on pull request 4: gate'), { checksFailed: true, kind: 'checks-failed', pr: 4, head: 'aaa' }); } };
  const go = () => runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters });
  await go(); // the first failure: a fix round
  await go().catch(() => {}); // the fix left the head as it was: the rerun call fails
  fail = false;
  await go();
  assert.deepEqual(reruns, [4]);
  assert.equal(rounds, 2, 'the rerun took no agent round');
});
