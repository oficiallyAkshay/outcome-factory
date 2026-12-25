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

test('a repository that takes no merge commit gets the same merge order, and the run may go to another machine', async () => {
  const { db, entry } = await diagnosed('D-2', { rebaseOnly: async () => true });
  assert.match(entry.body.text, /merge origin\/main into this branch/);
  assert.doesNotMatch(entry.body.text, /rebase this branch on origin\/main/);
  assert.ok(!entry.body.rewrites);
  assert.equal(rewriteDue(db, 'D-2'), false);
});

test('a waiting run with the old diagnosed text is freed at the update', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-3', source: 'test', job: 'merge', outcome: 'a' });
  db.addEntry({ ticket: 'D-3', kind: 'instruction', key: 'diagnosed:r:merge/merged:update-conflict', body: { text: 'The step "merged" broke. Cause: x. Fetch origin, rebase this branch on origin/main and resolve the conflicts.', rewrites: true } });
  assert.equal(rewriteDue(db, 'D-3'), false);
  db.addEntry({ ticket: 'D-3', kind: 'instruction', key: 'cleared:1', body: { text: 'Squash the commit that holds the word.', rewrites: true } });
  assert.equal(rewriteDue(db, 'D-3'), true, 'a real rewrite stays');
});

// OSS-4702 replay: pull request 855 kept conflicting after its resolve rounds and the diagnosed send-back, because main moved on
// while each round ran. The step is held and gets fresh rounds; the run ends with no engine fix and no question to the owner.
test('a conflict that outlives its send-back is held and resolved in fresh rounds, with no fix ticket and no question', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-4', source: 'test', job: 'merge', outcome: 'a' });
  const run = 'r-D-4';
  assert.ok(db.startRun({ id: run, ticket: 'D-4', job: 'merge', runbook: bundleOf({ merge }, 'merge') }));
  let rounds = 0, checks = 0;
  const agent = { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } };
  // The pull request conflicts on its first nine looks (three rounds, the send-back and a held round), then main stops moving.
  const waits = { merged: () => { if (++checks <= 9) throw Object.assign(new Error('merge conflict on pull request 855'), { conflict: true, kind: 'conflict' }); return true; } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  let res = await executeRun(db, run, engine);
  for (let i = 0; i < 20 && res.state === 'waiting'; i++) { db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }); res = await executeRun(db, run, engine); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.openQuestion('D-4'), null, 'no question');
  assert.equal(db.entries('D-4', 'question').length, 0);
  assert.ok(rounds >= 5, `rounds: ${rounds}`);
  const hows = db.keyed('stephandled').map(e => e.body.how);
  assert.ok(hows.length > 0 && hows.every(h => h === 'conflict-hold' || h === 'send-back'), `handled: ${hows}`);
});

// OSS-4724 replay: main moved on faster than the build resolved, so every round pushed a new head and the pull request conflicted
// again after the three holds. A conflict whose rounds keep moving the head is held on; no fix ticket and no question.
test('a conflict whose every round pushes a new head keeps being held, with no fix ticket and no question', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-5', source: 'test', job: 'merge', outcome: 'a' });
  const run = 'r-D-5';
  assert.ok(db.startRun({ id: run, ticket: 'D-5', job: 'merge', runbook: bundleOf({ merge }, 'merge') }));
  let checks = 0;
  const agent = { run: async () => ({ status: 'done', result: 'ok' }) };
  const waits = { merged: () => { if (++checks <= 30) throw Object.assign(new Error('merge conflict on pull request 880'), { conflict: true, kind: 'conflict', head: `h${checks}` }); return true; } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  let res = await executeRun(db, run, engine);
  for (let i = 0; i < 80 && res.state === 'waiting'; i++) { db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }); res = await executeRun(db, run, engine); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.entries('D-5', 'question').length, 0);
  const hows = db.keyed('stephandled').map(e => e.body.how);
  assert.ok(hows.filter(h => h === 'conflict-hold').length > 3 && !hows.includes('hold'), `handled: ${hows}`);
});

// OSS-4943 replay (run of OSS-4927, step build/push): main moved on while the build merged it, so the push was refused twice for not
// building on main. The build is sent back with fresh rounds; the run ends with no engine fix and no question to the owner.
test('a push refused for not building on main is sent back in fresh rounds, with no fix ticket and no question', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'D-6', source: 'test', job: 'merge', outcome: 'a' });
  const run = 'r-D-6';
  assert.ok(db.startRun({ id: run, ticket: 'D-6', job: 'merge', runbook: bundleOf({ merge }, 'merge') }));
  let rounds = 0, checks = 0;
  const agent = { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { if (++checks <= 4) throw Object.assign(new Error('push of of/OSS-4927 refused: it does not build on origin/main, so nothing was pushed; make the branch again from the current origin/main'), { kind: 'refused' }); return true; } };
  const engine = { runbooks: { merge }, adapters: { agent }, waits };
  let res = await executeRun(db, run, engine);
  for (let i = 0; i < 20 && res.state === 'waiting'; i++) { db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }); res = await executeRun(db, run, engine); }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.entries('D-6', 'question').length, 0);
  assert.ok(rounds >= 4, `rounds: ${rounds}`);
  assert.ok(db.keyed('stephandled').some(e => e.body.how === 'not-on-main-hold'));
});
