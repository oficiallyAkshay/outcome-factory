// "Take them out" clears the commits that would be pushed, not only the last state of the files: a branch that adds a protected file in
// one commit and deletes it in the next goes out with no second question and no commit that holds the lines. A key in an earlier
// commit still stops the push, and a commit already on GitHub is named plainly in the question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { screenDiff } from '../src/screen.mjs';
import { github } from '../adapters/github.mjs';
import { exec } from '../adapters/exec.mjs';
import { local } from '../adapters/tracker/local.mjs';

const guard = { before: async () => {}, exhausted() {} };
const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'push', kind: 'code', run: 'github.push', retries: 1, onFail: 'make', maxRedo: 2, with: { branch: 'of/W-1' } }] };
const PROTECT = ['.github/**'];

function repoWith() {
  const root = mkdtempSync(join(tmpdir(), 'of-takeout-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...a],
    { stdio: 'pipe', env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString().trim();
  g('init', '-q', '--bare', remote); g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.js'), 'x\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main'); g('-C', repo, 'checkout', '-qb', 'of/W-1');
  const commit = (files, msg) => {
    for (const [f, text] of Object.entries(files)) {
      if (text === null) g('-C', repo, 'rm', '-q', f); else { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); }
    }
    g('-C', repo, 'add', '-A'); g('-C', repo, 'commit', '-qm', msg);
  };
  return { root, repo, g: (...a) => g('-C', repo, ...a), commit, hub: github({ cwd: repo, run: exec, guard }) };
}

// The first agent run commits `first`; when it is told to take the lines out, it deletes `del` in a new commit.
function world(hub, { first, del, protect = PROTECT, commit }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review', body: 'Goal\n\nDone when:\n- First' });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', parent: 'O-1', outcome: 'O-1', line: 1, intent: 'open', repo: 'x' });
  let n = 0;
  const agent = { run: async ({ instructions }) => { n++; if (n === 1 && first) commit(first, 'Add the work'); if (/Take the stopped lines out/.test(instructions.join('\n'))) commit(del, 'Take the lines out'); return { status: 'done', result: 'x' }; } };
  const screen = { tracker: false, protected: protect };
  const adapters = screened({ tracker: local({ db }), github: hub, agent }, { screen, db });
  const { code, waits } = builtins(adapters, { screen });
  db.startRun({ id: 'r', ticket: 'W-1', job: 'build' });
  const once = () => runJob(db, { run: 'r', runbook: build, ticket: db.ticket('W-1'), code, waits, adapters });
  // A step sent back to the build is run again at once: the owner's wait and the end are what a test reads.
  const go = async () => { let r = await once(); for (let i = 0; i < 6 && r.redo; i++) r = await once(); return r; };
  return { db, go };
}
const takeOut = db => answer(db, 'W-1', { round: db.openQuestion('W-1').round, choice: 'Take them out' });
const lines = Array.from({ length: 46 }, (_, i) => `step ${i}: run`).join('\n') + '\n';

test('after Take them out, the unpushed commits go out without the lines: no second question and no commit that holds them', async () => {
  const { root, g, commit, hub } = repoWith();
  try {
    const { db, go } = world(hub, { first: { '.github/ci.yml': lines, 'b.js': 'y\n' }, del: { '.github/ci.yml': null }, commit });
    assert.equal((await go()).state, 'waiting');
    assert.equal(db.entries('W-1', 'question').length, 1);
    takeOut(db);
    const res = await go();
    assert.equal(res.state, 'done', JSON.stringify(res));
    assert.equal(db.entries('W-1', 'question').length, 1, 'the owner is asked once');
    const tip = g('rev-parse', 'of/W-1');
    assert.equal(g('ls-remote', 'origin', 'refs/heads/of/W-1').split(/\s+/)[0], tip, 'the branch is pushed');
    assert.equal(g('log', '-p', '--format=%H', 'origin/main..of/W-1', '--', '.github'), '', 'no commit of the branch holds the lines');
    assert.equal(g('show', 'of/W-1:b.js'), 'y', 'the rest of the change stays');
    assert.ok(db.entries('W-1', 'note').some(e => e.key.startsWith('dropped:W-1:')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a key in an earlier unpushed commit still stops the push after Take them out', async () => {
  const { root, g, commit, hub } = repoWith();
  try {
    const key = ['gh', 'p_', 'B'.repeat(36)].join('');
    const { db, go } = world(hub, { first: { '.github/ci.yml': lines, 'src/k.js': `const t = '${key}';\n` }, del: { '.github/ci.yml': null, 'src/k.js': null }, commit });
    let res = await go();
    for (let i = 0; i < 3 && res.state === 'waiting' && db.openQuestion('W-1'); i++) { takeOut(db); res = await go(); }
    assert.notEqual(res.state, 'done', JSON.stringify(res));
    assert.equal(g('ls-remote', 'origin', 'refs/heads/of/W-1'), '', 'nothing was pushed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a commit already on GitHub is not rewritten, and the question says the lines are only in an earlier commit', async () => {
  const { root, g, commit, hub } = repoWith();
  try {
    const { db, go } = world(hub, { first: { '.github/ci.yml': lines, 'b.js': 'y\n' }, del: { '.github/ci.yml': null }, commit });
    assert.equal((await go()).state, 'waiting');
    g('push', '-q', 'origin', 'of/W-1'); // the commit with the lines is already on GitHub
    takeOut(db);
    const res = await go();
    assert.equal(res.state, 'waiting', JSON.stringify(res));
    const q = db.openQuestion('W-1').body;
    assert.match(q.body, /only in an earlier commit/);
    assert.match(q.body, /already on GitHub/);
    assert.equal(db.entries('W-1', 'question').length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('screenDiff marks a line that a later commit takes out, and no other line', async () => {
  const id = n => String(n).repeat(40);
  const diff = [`\0${id(1)}\nt <t@e>\nt <t@e>\nAdd\n\0\0`, 'diff --git a/.github/c.yml b/.github/c.yml', 'new file mode 100644', '--- /dev/null', '+++ b/.github/c.yml', '@@ -0,0 +1,2 @@', '+one', '+two',
    `\0${id(2)}\nt <t@e>\nt <t@e>\nDrop\n\0\0`, 'diff --git a/.github/c.yml b/.github/c.yml', '--- a/.github/c.yml', '+++ b/.github/c.yml', '@@ -1 +0,0 @@', '-one'].join('\n');
  const [stop] = await screenDiff(diff, { protected: PROTECT });
  const mark = stop.lines.filter(l => l.sign !== 'm').map(l => `${l.sign}${l.text}:${!!l.gone}`);
  assert.deepEqual(mark, ['+one:true', '+two:false', '-one:true']);
});
