// Replays a merge step held 4 times because the base branch is red: it stays a wait, spends no try and ends in no fault or question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';

test('a merge held for a red main many times over stays waiting with no fix and no question', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  try {
    const runbook = { id: 'x', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] };
    const waits = { merged: () => { throw Object.assign(new Error('pull request 921 not merged: gate is red on main'), { kind: 'transient', mainRed: true }); } };
    for (let i = 0; i < 8; i++) { await runJob(db, { run: 'r', runbook, ticket: { id: 'N-1', source: 'test', job: 'x', outcome: 'a' }, waits, policy: { transientTries: 3 } }); t += 3_600_000; }
    const s = db.step('r', 'x/merged');
    assert.equal(s.state, 'waiting');
    assert.equal(s.output.tries, 0);
    assert.equal(s.output.mainRed, true);
    assert.match(s.output.error, /gate is red on main/);
  } finally { db.close(); }
});
