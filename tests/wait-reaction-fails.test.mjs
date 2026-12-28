// A fault in the handling of a wait ends in a stored next time on the step that waits, never on a done step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'merged', kind: 'wait', until: 'c' }] };
const setup = fault => {
  const db = open(':memory:');
  const waits = { c: () => { throw fault(); } };
  return { db, go: () => runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters: { agent: { run: async () => 'built' } } }) };
};

for (const withAt of [true, false])
  test(`a GitHub call that throws ${withAt ? 'with' : 'without'} retryAt leaves a next time on the waiting step`, async () => {
    const at = Date.now() + 600_000;
    const { db, go } = setup(() => Object.assign(new Error('GitHub did not answer'), withAt ? { retryAt: at, github: true } : { code: 'ECONNRESET' }));
    await go().catch(() => {});
    const s = db.step('r', 'b/merged');
    assert.equal(s.state, 'waiting');
    assert.ok(s.output.retryAt > Date.now(), 'a next time is stored');
    if (withAt) assert.ok(s.output.retryAt >= at - 1000, 'the fault\'s own time is kept');
    assert.equal(db.step('r', 'b/build')?.state, 'done', 'the done step is untouched');
  });
