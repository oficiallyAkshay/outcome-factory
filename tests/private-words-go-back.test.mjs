// A private word in a push goes back to the build, never to the owner (src/questions.mjs cleared): 3 times in a run, each with the
// file and the word, then a fix ticket in the ticket's own outcome (src/diagnose.mjs). A protected path still asks, and removed lines
// never stop a push.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const WORD = 'zebracorn';
// As the push reads it (src/screen.mjs logArgs): one commit, its id, author, committer and message, then its diff.
const diffOf = (path, lines) => [`\0${'c'.repeat(40)}`, 'A Builder <noreply@example.invalid>', 'A Builder <noreply@example.invalid>', 'Write the guide', '\0\0',
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...lines].join('\n');
const withWord = diffOf('docs/guide.md', [`+Ask the ${WORD} team.`]);
const clean = diffOf('docs/guide.md', ['+Ask the team.']);
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'push', kind: 'code', run: 'github.push', retries: 1, onFail: 'make', maxRedo: 2, with: { branch: 'of/W-1' } }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };

// A build whose agent changes the branch's diff each time it runs (diffs[n] after its nth run), on a run under outcome O-1.
function world(diffs, screen = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-words-'));
  const wordsFile = join(dir, 'words.txt');
  writeFileSync(wordsFile, `${WORD}\n`);
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', parent: 'O-1', outcome: 'O-1', line: 1, intent: 'open' });
  const told = [], pushed = [];
  const hub = { diff: async () => diffs[Math.min(told.length, diffs.length) - 1], named: async () => true, push: async a => { pushed.push(a.branch); return a.branch; } };
  const all = { wordsFile, tracker: false, ...screen };
  const adapters = screened({ tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return { status: 'done', result: 'x' }; } } }, { screen: all, db });
  const { code, waits } = builtins(adapters, { screen: all });
  const engine = { runbooks: { build }, rules, adapters, code, waits };
  const run = 'W-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'W-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const go = async () => {
    if (db.run(run).state === 'waiting') assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
    return executeRun(db, run, engine);
  };
  return { db, go, told, pushed, run };
}

test('a private word goes back to the build 3 times with its file and word: no question, nothing pushed', async () => {
  const { db, go, told, pushed } = world([withWord]);
  for (let i = 1; i <= 3; i++) {
    const res = await go();
    assert.equal(res.redo, 'make', `send-back ${i}: ${JSON.stringify(res)}`);
    assert.equal(db.openQuestion('W-1'), null, `send-back ${i} posts no question`);
  }
  await go();
  assert.equal(told.length, 4, 'the build ran once and was sent back 3 times');
  for (const said of told.slice(1)) {
    assert.match(said, /docs\/guide\.md/);
    assert.match(said, new RegExp(`"${WORD}"`));
    assert.match(said, /commit cccccc[c] file docs\/guide\.md/);
    assert.match(said, /every commit of the branch/);
  }
  assert.equal(db.entries('W-1', 'question').length, 0, 'no question is ever stored');
  assert.deepEqual(pushed, []);
});

test('after the third send-back a fix ticket is filed in the same outcome and the ticket waits on it', async () => {
  const { db, go, pushed, run } = world([withWord]);
  for (let i = 0; i < 3; i++) await go();
  const res = await go();
  assert.equal(res.state, 'cancelled', JSON.stringify(res));
  assert.equal(db.run(run).end_reason, 'withdrawn');
  const [fix, ...more] = db.tickets().filter(t => t.parent === 'O-1' && /^Fix the engine fault/.test(t.title ?? ''));
  assert.ok(fix, 'a fix ticket stands under O-1');
  assert.equal(more.length, 0, 'one fix ticket');
  assert.match(fix.body, /sent each private word back 3 times/);
  assert.deepEqual(db.ticket('W-1').blockers, [fix.id]);
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES').length, 0, 'nothing under the fallback outcome');
  assert.equal(db.entries('W-1', 'question').length, 0);
  assert.deepEqual(pushed, []);
});

test('a build that takes the word out pushes with no question', async () => {
  const { db, go, pushed } = world([withWord, clean]);
  assert.equal((await go()).redo, 'make');
  assert.equal((await go()).state, 'done');
  assert.equal(db.entries('W-1', 'question').length, 0);
  assert.deepEqual(pushed, ['of/W-1']);
});

test('a word and a protected path: the word goes back first, then the protected path alone asks', async () => {
  const both = diffOf('deploy/app.conf', [`+owner = ${WORD}`]);
  const { db, go, pushed } = world([both, diffOf('deploy/app.conf', ['+owner = ops'])], { protected: ['deploy/**'] });
  assert.equal((await go()).redo, 'make');
  assert.equal(db.openQuestion('W-1'), null);
  const res = await go();
  assert.equal(res.state, 'waiting');
  const q = db.openQuestion('W-1').body;
  assert.match(q.body, /protected \(1 line\)/);
  assert.doesNotMatch(q.body, /private-words/);
  assert.ok(!q.choices.some(c => /private word/i.test(c.description ?? '')));
  assert.deepEqual(pushed, []);
});

test('a protected path still asks, and 1,000 removed lines do not stop a push', async () => {
  const asks = world([diffOf('deploy/app.conf', ['+owner = ops'])], { protected: ['deploy/**'] });
  assert.equal((await asks.go()).state, 'waiting');
  assert.equal(asks.db.openQuestion('W-1').body.text, 'Let this change go out?');
  assert.deepEqual(asks.pushed, []);
  const removed = diffOf('src/old.mjs', Array.from({ length: 1000 }, (_, i) => `-const line${i} = ${i};`));
  const goes = world([removed]);
  assert.equal((await goes.go()).state, 'done');
  assert.equal(goes.db.entries('W-1', 'question').length, 0);
  assert.deepEqual(goes.pushed, ['of/W-1']);
});
