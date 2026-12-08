import { test } from 'node:test';
import assert from 'node:assert/strict';
import { github, errorKind } from '../adapters/github.mjs';
import { kindOf } from '../src/runner.mjs';

const timedOut = () => Object.assign(new Error('gh timed out after 120000 ms'), { timedOut: true });
const guard = { before: async () => {}, exhausted() {} };

test('a timed-out gh or git call is a transient fault, not a fatal stop', async () => {
  assert.equal(errorKind(timedOut()), 'transient');
  assert.equal(kindOf(timedOut()), 'transient');
  const gh = github({ repo: 'o/r', run: async () => { throw timedOut(); }, guard });
  await assert.rejects(gh.armMerge(1), e => e.kind === 'transient');
});

test('gh and git calls get a short default timeout, a push a longer one', async () => {
  const seen = [];
  const run = async (cmd, args, opts) => { seen.push([cmd, args[0], opts?.timeout]); return args[0] === 'rev-parse' ? 'abc\n' : ''; };
  const gh = github({ repo: 'o/r', run, guard });
  await gh.push({ branch: 'b', cwd: '/x' });
  const t = Object.fromEntries(seen.map(([c, a, ms]) => [`${c} ${a}`, ms]));
  assert.equal(t['git rev-parse'], 120_000);
  assert.equal(t['git push'], 300_000);
});

test('a wait step that meets short faults in a row fails after limits.transientTries, not never', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-9', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r9', ticket: 'T-9', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
  const waits = { merged: async () => { throw Object.assign(new Error('timed out'), { kind: 'transient' }); } };
  const go = () => runJob(db, { run: 'r9', runbook, ticket: db.ticket('T-9'), waits, policy: { transientTries: 3 } });
  assert.equal((await go()).state, 'waiting');
  assert.equal((await go()).state, 'waiting');
  const r = await go();
  assert.equal(r.state, 'failed');
  assert.equal(r.kind, 'transient');
});
