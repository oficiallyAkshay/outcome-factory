// A private word in a commit the branch already holds goes back to the build marked `rewrites`, so the step runs in a local cell (the
// other machine and a Railway cell refuse the force push it needs). And the engine never settles a question with a choice that has
// the engine act on the branch: no code does that act.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { raise, settleChoice } from '../src/questions.mjs';
import { engineAct, engineActs } from '../src/choice-rules.mjs';
import { placeRun, rewriteDue, railwayFits } from '../src/place.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { remoteOf, PLACE, STAYWHY } from '../adapters/agent/remote.mjs';

const WORD = 'zebracorn';
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'push', kind: 'code', run: 'github.push', retries: 1, onFail: 'make', maxRedo: 2, with: { branch: 'of/W-1' } }] };
const wordsIn = dir => { const f = join(dir, 'words.txt'); writeFileSync(f, `${WORD}\n`); return f; };

// The build runbook over `hub`, on a ticket under an outcome, with a counting agent.
function world(hub, root) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', parent: 'O-1', outcome: 'O-1', line: 1, intent: 'open', repo: 'x' });
  const told = [], screen = { wordsFile: wordsIn(root), tracker: false };
  const adapters = screened({ tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return { status: 'done', result: 'x' }; } } }, { screen, db });
  const { code: built, waits } = builtins(adapters, { screen });
  const code = { ...built, 'github.push': () => adapters.github.push({ ticket: 'W-1', branch: 'of/W-1' }) }; // the screened push, as a step
  const run = 'W-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'W-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  return { db, told, run, go: () => executeRun(db, run, { runbooks: { build }, rules: {}, adapters, code, waits }) };
}

// ---- A hit in the text of an earlier commit: the build rewrites the branch, on the engine machine ------------------------------

const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3;
// As the push reads it (src/screen.mjs logArgs): two commits, the earlier one with the word in a file.
const twoCommits = [`\0${'a'.repeat(40)}`, 'A Builder <noreply@example.invalid>', 'A Builder <noreply@example.invalid>', 'Write the guide', '\0\0',
  'diff --git a/docs/guide.md b/docs/guide.md', '--- a/docs/guide.md', '+++ b/docs/guide.md', '@@ -1 +1 @@', `+Ask the ${WORD} team.`,
  `\0${'b'.repeat(40)}`, 'A Builder <noreply@example.invalid>', 'A Builder <noreply@example.invalid>', 'Add the index', '\0\0',
  'diff --git a/docs/index.md b/docs/index.md', '--- a/docs/index.md', '+++ b/docs/index.md', '@@ -1 +1 @@', '+The guide.'].join('\n');

test('a hit in the text of an earlier commit sends the step to a local cell, never to the other machine or a Railway cell', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-rewrites-'));
  const hub = { diff: async () => twoCommits, push: async () => assert.fail('nothing is pushed') };
  const { db, run, go } = world(hub, root);
  // The build ran on the other machine, and a Railway cell stands free.
  db.kv(`${PLACE}${run}`, 'remote');
  db.kv('burst-cell:c1', JSON.stringify({ id: 'c1', state: 'up', url: 'http://cell.invalid', run: null }));
  const res = await go();
  assert.equal(res.redo, 'make', JSON.stringify(res));
  const sent = db.entries('W-1', 'instruction').find(e => e.key.startsWith('screen-words:'));
  assert.equal(sent.body.rewrites, true, 'the send-back is marked as a rewrite of the branch');
  assert.match(sent.body.text, /commit aaaaaaa file docs\/guide\.md/);
  assert.notEqual(db.kv(`${STAYWHY}${run}`), null, 'the run leaves the other machine and stays here');
  assert.equal(rewriteDue(db, 'W-1'), true);
  assert.equal(db.entries('W-1', 'question').length, 0);
  // A new run of the ticket, while no build took the instruction: a local cell, though the other machine and a burst cell are free.
  const t = db.ticket('W-1');
  assert.equal(railwayFits(db, t, remote), false, 'no Railway cell takes it');
  assert.equal(placeRun(db, t, { remote, total }), 'local');
  assert.equal(placeRun(db, t, { remote, total, full: true }), null, 'with no local cell free it waits; it never goes to a Railway cell');
  db.addEntry({ ticket: 'W-1', kind: 'instruction', key: `g:${sent.key}`, body: { given: sent.key, run, step: 'build/make' } });
  assert.equal(placeRun(db, t, { remote, total }), 'remote', 'once a build took it, the ticket may run there again');
  rmSync(root, { recursive: true, force: true });
});

// ---- The engine never settles a question with an act it cannot do -----------------------------------------------------------------

// The shape of the live question: a refused push for a commit author, asked from the other machine, with the engine's reset first.
const ASK = {
  need: { kind: 'ticket' },
  text: 'The push is refused for the author of an earlier commit. Who clears it?', class: 'other',
  body: 'The branch holds a commit whose author is refused. This machine may not force a push, so a clean commit cannot replace it.',
  suggestion: 'The engine resets the branch', evidence: 'the push was refused: commit 1a2b3c4 author',
  choices: [
    { label: 'The engine resets the branch', description: 'The engine resets the branch to main and this build commits the same change again.', undoable: true },
    { label: 'Ask the owner', description: 'He clears the branch by hand.', needsOwner: true },
  ],
};

test('the engine does not decide a choice that asks the engine to reset a branch: no decision is stored, and the question stays open', async () => {
  assert.equal(settleChoice(ASK), null);
  const db = open(':memory:');
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', intent: 'open' });
  const round = await raise(db, 'W-1', ASK, {});
  assert.equal(db.entries('W-1', 'decision').length, 0, 'the engine decided nothing');
  assert.equal(db.entries('W-1', 'answer').length, 0);
  assert.equal(db.openQuestion('W-1')?.round, round);
  assert.ok(!db.entries('W-1', 'instruction').some(e => /The engine decided/.test(e.body.text ?? '')));
});

test('with another choice that can be undone, the engine takes that one and says why; a choice with no engine act is settled as before', () => {
  const other = { label: 'Keep the branch and stop', description: 'Nothing is pushed.', undoable: true };
  const took = settleChoice({ ...ASK, choices: [...ASK.choices, other] });
  assert.equal(took.choice, 'Keep the branch and stop');
  assert.match(took.why, /needs the owner or cannot be undone/);
  assert.equal(settleChoice({ ...ASK, suggestion: other.label, choices: [other, { label: 'Rename it', description: 'One line changes.', undoable: true }] }).choice, other.label);
});

test('a choice is read as an act of the engine on the branch by its label or its description', () => {
  for (const said of ['The engine resets the branch', 'Let the engine force-push the clean commit', 'The engine will rewrite the commits under its own identity',
    'Wait for the engine to reset of/W-1', 'The branch is reset by the engine', 'Engine re-authors the two commits', 'The engine machine squashes the branch into one commit'])
    assert.equal(engineAct({ label: said }), true, said);
  assert.equal(engineAct({ label: 'Option A', description: 'The engine then resets the branch and the build commits again.' }), true);
  for (const said of ['Rename it', 'Keep the old name', 'Squash the branch myself and push again', 'Run the step on the engine machine', 'The engine opens the pull request as usual', 'Reset the counter'])
    assert.equal(engineAct({ label: said, description: 'Nothing else changes.' }), false, said);
  assert.deepEqual(engineActs(ASK), ['The engine resets the branch']);
});

test('a build that asks the engine to reset its branch gets the question back once, and the step then runs on the engine machine', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', intent: 'open', repo: 'x' });
  const told = [], places = [];
  const run = 'W-1#1', only = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const agent = { run: async ({ instructions }) => {
    told.push(instructions.join('\n')); places.push(db.kv(`${PLACE}${run}`));
    if (told.length === 1) throw Object.assign(new Error('blocked'), { blocked: true, question: { ...ASK } });
    return { status: 'done', result: 'one clean commit' };
  } };
  assert.ok(db.startRun({ id: run, ticket: 'W-1', job: 'build', runbook: bundleOf({ build: only }, 'build') }));
  db.kv(`${PLACE}${run}`, 'remote');
  const opts = { runbooks: { build: only }, rules: {}, adapters: { agent, tracker: local({ db }) }, code: {}, waits: {} };
  const waits = await executeRun(db, run, opts);
  assert.equal(waits.state, 'waiting', 'the move to the engine machine waits for a free local cell');
  assert.deepEqual(places, ['remote']);
  db.kvDelete(`cell:moved:${run}`); // the controller admits it (src/place.mjs goOn)
  assert.ok(db.moveRun(run, [db.run(run).state], 'running'));
  const res = await executeRun(db, run, opts);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.deepEqual(places, ['remote', null], 'the second try runs here');
  assert.match(told[1], /asks the engine to act on the branch, and no answer makes the engine do that/);
  assert.match(told[1], /"The engine resets the branch"/);
  assert.equal(db.entries('W-1', 'question').length, 0, 'no question is stored');
  assert.equal(db.entries('W-1', 'decision').length, 0, 'and none is decided');
});
