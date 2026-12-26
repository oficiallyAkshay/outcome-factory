// Only the owner's own words allow a skipped commit or push check: the engine never decides a question that asks to skip one,
// whatever class the run gave it, and the run gets it back once with the rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { settleChoice } from '../src/questions.mjs';
import { skipsCheck, SKIP_BACK } from '../src/choice-rules.mjs';
import { createController } from '../src/controller.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const ROUND1 = [
  { text: 'May the merge commit go in with the key scan flagging a false match?', suggestion: 'Yes, commit the merge with the one false-match check skipped', choices: [{ label: 'Yes, commit the merge with the one false-match check skipped', undoable: true }, { label: 'No', undoable: true }] },
  { text: 'The key scan stops the merge commit. What now?', suggestion: 'Allow the merge commit; those keys are already on main', choices: [{ label: 'Allow the merge commit; those keys are already on main', undoable: true }, { label: 'Fix the keys', undoable: true }] },
];

test('the round 1 questions of two real runs are never decided by the engine', () => {
  for (const q of ROUND1) {
    assert.equal(skipsCheck(q), true);
    assert.equal(settleChoice({ ...q, class: 'other', undoable: true }), null);
  }
});

test('a normal question about a merge is still decided by the engine', () => {
  const q = { text: 'Merge the pull request now or after the next release?', suggestion: 'Merge now', choices: [{ label: 'Merge now', undoable: true }, { label: 'Wait', undoable: true }] };
  assert.equal(skipsCheck(q), false);
  assert.equal(settleChoice({ ...q, class: 'other' }).choice, 'Merge now');
});

test('the run gets the question back once with the rule, and no decision is written', async () => {
  const db = open(), seen = [];
  let calls = 0;
  const q = { status: 'blocked', result: 'Skip the commit hook for the merge?', suggestion: 'Skip the hook', evidence: 'it flags a false match', class: 'other', choices: [{ label: 'Skip the hook', undoable: true }, { label: 'Keep it on', undoable: true }] };
  const results = [q, { status: 'done', result: 'kept the check on' }];
  const base = cliAgent({ preset: 'codex', run: async () => `RESULT: ${JSON.stringify(results[Math.min(calls++, 1)])}` });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const tracker = { comment: async () => ({ success: true }) }, chat = { post: async () => ({ ok: true }) };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } }, adapters: { agent, tracker, chat } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.equal(calls, 2);
  assert.ok(seen[1].join('\n').includes(SKIP_BACK));
  assert.equal(db.entries('L-1', 'decision').length, 0);
  assert.equal(db.entries('L-1', 'question').length, 0);
});
