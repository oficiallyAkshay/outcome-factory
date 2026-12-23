// A conflict the diagnosis finds is sent back as a merge of main on any machine; only a repository that takes no merge commit rewrites.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { rewriteDue } from '../src/place.mjs';

const merge = { id: 'merge', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] };
const again = (db, run) => assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));

async function diagnosed(id, github) {
  const db = open(':memory:');
  db.upsertTicket({ id, source: 'test', job: 'merge', outcome: 'a' });
  const run = `r-${id}`;
  assert.ok(db.startRun({ id: run, ticket: id, job: 'merge', runbook: bundleOf({ merge }, 'merge') }));
  const agent = { run: async () => ({ status: 'done', result: 'ok' }) };
  const waits = { merged: () => { throw Object.assign(new Error('merge conflict on pull request 342'), { conflict: true, kind: 'conflict' }); } };
  const engine = { runbooks: { merge }, adapters: { agent, ...(github && { github }) }, waits };
  let res;
  for (let i = 0; i < 4; i++) { if (db.run(run).state === 'waiting') again(db, run); res = await executeRun(db, run, engine); }
  const entry = db.entries(id, 'instruction').find(e => e.key.startsWith('diagnosed:'));
  return { db, res, entry };
}

test('the diagnosed conflict is a merge of main with no rewrite, so the run may go to another machine', async () => {
  const { db, res, entry } = await diagnosed('D-1');
  assert.equal(res.redo, 'make');
  assert.match(entry.body.text, /merge origin\/main into this branch.*never a rebase and never a force push/);
  assert.doesNotMatch(entry.body.text, /rebase this branch on origin\/main/);
  assert.ok(!entry.body.rewrites);
  assert.equal(rewriteDue(db, 'D-1'), false);
});

test('a repository that takes no merge commit still gets the order to rewrite, and the run stays here', async () => {
  const { db, entry } = await diagnosed('D-2', { rebaseOnly: async () => true });
  assert.match(entry.body.text, /rebase this branch on origin\/main/);
  assert.equal(entry.body.rewrites, true);
  assert.equal(rewriteDue(db, 'D-2'), true);
});

test('a waiting run with the old diagnosed text is freed at the update', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-3', source: 'test', job: 'merge', outcome: 'a' });
  db.addEntry({ ticket: 'D-3', kind: 'instruction', key: 'diagnosed:r:merge/merged:update-conflict', body: { text: 'The step "merged" broke. Cause: x. Fetch origin, rebase this branch on origin/main and resolve the conflicts.', rewrites: true } });
  assert.equal(rewriteDue(db, 'D-3'), false);
  db.addEntry({ ticket: 'D-3', kind: 'instruction', key: 'cleared:1', body: { text: 'Squash the commit that holds the word.', rewrites: true } });
  assert.equal(rewriteDue(db, 'D-3'), true, 'a real rewrite stays');
});
