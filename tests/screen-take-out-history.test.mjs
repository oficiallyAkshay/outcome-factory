// "Take them out" clears the commits that would be pushed, not only the last state of the files: a branch that adds a protected file in
// one commit and deletes it in the next goes out with no second question and no commit that holds the lines. A key in an earlier
// commit still stops the push, and a commit already on GitHub is named plainly in the question. The agent pushes by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { screenDiff } from '../src/screen.mjs';
import { BRANCH, world } from './fixtures/push-world.mjs';

const lines = Array.from({ length: 46 }, (_, i) => `step ${i}: run`).join('\n') + '\n';
const add = ({ put, push }) => { put({ '.github/ci.yml': lines, 'b.js': 'y\n' }, 'Add the work'); push(); };
// The agent deletes the lines in a new commit on top, so only an earlier commit of the branch still holds them.
const drop = ({ git, push }) => { git('rm', '-q', '.github/ci.yml'); git('commit', '-qm', 'Take the lines out'); push(); };
const land = ({ push, merge }) => { if (!push()) merge(); };
const protect = ['.github/**'];
const tipOnGitHub = w => w.sh('ls-remote', 'origin', `refs/heads/${BRANCH}`).split(/\s+/)[0];

test('after Take them out, the unpushed commits go out without the lines: no second question and no commit that holds them', async () => {
  const w = world([add, drop, land], { protect });
  assert.equal((await w.go()).state, 'waiting');
  assert.equal(w.db.entries('A-1', 'question').length, 1);
  w.say('Take them out');
  const res = await w.go();
  assert.equal(res.state, 'done', JSON.stringify([res, w.pushes]));
  assert.equal(w.db.entries('A-1', 'question').length, 1, 'the owner is asked once');
  assert.match(w.pushes[1], /protected/, 'the commit that holds the lines never left');
  assert.equal(w.pushes[2], null);
  const tip = w.sh('rev-parse', BRANCH);
  assert.equal(tipOnGitHub(w), tip, 'the branch is pushed');
  assert.equal(w.sh('log', '-p', '--format=%H', `origin/main..${tip}`, '--', '.github'), '', 'no commit of the branch holds the lines');
  assert.equal(w.sh('show', `${tip}:b.js`), 'y', 'the rest of the change stays');
  assert.ok(w.db.entries('A-1', 'note').some(e => e.key.startsWith('dropped:A-1:')));
});

test('a key in an earlier unpushed commit still stops the push after Take them out', async () => {
  const key = ['gh', 'p_', 'B'.repeat(36)].join('');
  // The key reaches the push only past the commit hook (src/agent-commit.mjs refuses it when made).
  const hide = ({ git, put, push }) => {
    writeFileSync(join(git('rev-parse', '--show-toplevel'), 'k.js'), `const t = '${key}';\n`);
    git('add', '-A'); git('commit', '--no-verify', '-qm', 'Add the client');
    git('rm', '-q', 'k.js', '.github/ci.yml'); git('commit', '-qm', 'Take the lines out');
    put({ 'c.js': 'z\n' }, 'More'); push();
    return { status: 'failed', result: 'stuck', tried: 'x', suggestion: 'y' };
  };
  const w = world([add, hide], { protect });
  assert.equal((await w.go()).state, 'waiting');
  w.say('Take them out');
  const res = await w.go();
  assert.notEqual(res.state, 'done', JSON.stringify(res));
  assert.ok(w.pushes.length >= 2);
  for (const p of w.pushes.slice(1)) assert.match(p, /secret/);
  assert.equal(tipOnGitHub(w), '', 'nothing was pushed');
  assert.equal(w.db.entries('A-1', 'question').length, 1, 'a key is never asked about');
});

test('a commit already on GitHub is not rewritten, and the question says the lines are only in an earlier commit', async () => {
  const w = world([add, drop], { protect });
  assert.equal((await w.go()).state, 'waiting');
  w.sh('push', '-q', 'origin', BRANCH); // the commit with the lines is already on GitHub
  const there = tipOnGitHub(w);
  w.say('Take them out');
  const res = await w.go();
  assert.equal(res.state, 'waiting', JSON.stringify([res, w.pushes]));
  const q = w.db.openQuestion('A-1').body;
  assert.match(q.body, /only in an earlier commit/);
  assert.match(q.body, /already on GitHub/);
  assert.equal(w.db.entries('A-1', 'question').length, 2);
  assert.equal(tipOnGitHub(w), there);
});

test('screenDiff marks a line that a later commit takes out, and no other line', async () => {
  const id = n => String(n).repeat(40);
  const diff = [`\0${id(1)}\nt <t@e>\nt <t@e>\nAdd\n\0\0`, 'diff --git a/.github/c.yml b/.github/c.yml', 'new file mode 100644', '--- /dev/null', '+++ b/.github/c.yml', '@@ -0,0 +1,2 @@', '+one', '+two',
    `\0${id(2)}\nt <t@e>\nt <t@e>\nDrop\n\0\0`, 'diff --git a/.github/c.yml b/.github/c.yml', '--- a/.github/c.yml', '+++ b/.github/c.yml', '@@ -1 +0,0 @@', '-one'].join('\n');
  const [stop] = await screenDiff(diff, { protected: protect });
  const mark = stop.lines.filter(l => l.sign !== 'm').map(l => `${l.sign}${l.text}:${!!l.gone}`);
  assert.deepEqual(mark, ['+one:true', '+two:false', '-one:true']);
});
