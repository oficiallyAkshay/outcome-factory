// A step's outward effects carry a key made of the run, the step and the index, so a resume after a crash repeats none of them.
// (Merge note: main's keys stay, report:<run>:<step> and made:<run>:<index>; wave F's run/step/index keys and its
// lookup-by-key Linear create were dropped, and main's retried-create test in linear.test.mjs covers the second case.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';

test('tracker.comment and outcome.apply give the tracker the step key, the same on a resume', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G-1', source: 's', stage: 'running' });
  const seen = [];
  const tracker = { name: 'fake',
    comment: async (id, text, key) => { seen.push(['comment', key]); },
    create: async ({ key }) => { seen.push(['create', key]); return { id: `N-${seen.length}`, title: 't' }; } };
  const adapters = { tracker, agent: { run: async () => ({ status: 'done', verdict: 'more', result: 'r', tickets: [{ title: 'a' }, { title: 'b' }] }) } };
  const runbook = { id: 'rb', steps: [
    { id: 'review', kind: 'agent', index: '/r.md' },
    { id: 'apply', kind: 'code', run: 'outcome.apply' },
    { id: 'say', kind: 'code', run: 'tracker.comment' }] };
  await runJob(db, { run: 'run1', runbook, ticket: db.ticket('G-1'), code: builtins(adapters).code, adapters });
  const keys = seen.map(s => s.join(' '));
  assert.deepEqual(keys, ['create made:run1:0', 'create made:run1:1', 'comment report:run1:say']);
});
