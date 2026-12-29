// A fresh reviewer that finds the finished page differs from the picked look three times is a fault of the page, not a
// repeated-shape fault of the engine: no fix ticket is filed for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, executeRun } from '../src/runner.mjs';
import { MATCH_BACK, isMatchBack } from '../src/design-gate.mjs';

test('the page send-back text is told apart from other answers', () => {
  assert.equal(isMatchBack(MATCH_BACK(['a tag is clipped'])), true);
  assert.equal(isMatchBack('the look was refused: x'), false);
});

test('three page faults do not file an engine fix', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 't', job: 'design', intent: 'open' });
  const runbook = { id: 'design', steps: [{ id: 'matched', kind: 'code', run: 'matched' }] };
  const code = { matched: () => { const m = MATCH_BACK(['a dark sliver of a tag is cut off at the right edge']); throw Object.assign(new Error(m), { reask: m }); } };
  for (let i = 1; i <= 4; i++) {
    db.startRun({ id: `T-1#${i}`, ticket: 'T-1', job: 'design' });
    await runJob(db, { run: `T-1#${i}`, runbook, ticket: db.ticket('T-1'), code, waits: {}, adapters: {}, rules: {} }).catch(() => {});
  }
  assert.equal(db.tickets().filter(t => t.id !== 'T-1').length, 0);
});
