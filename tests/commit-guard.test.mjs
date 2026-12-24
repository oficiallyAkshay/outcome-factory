// An agent run's git refuses a commit that holds a private word or a key-shaped line, as it is made (adapters/agent/push-guard.mjs,
// src/agent-commit.mjs): in an added line, a file name or the message. A clean commit passes, a private repository is not read for
// private words, and the repository's own pre-commit and commit-msg hooks still run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cliAgent } from '../adapters/agent/cli.mjs';

const place = () => {
  const root = mkdtempSync(join(tmpdir(), 'of-commit-guard-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' }).toString();
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  const words = join(root, 'words.txt'); writeFileSync(words, 'zebracorn\n');
  return { root, repo, words, g };
};

// Runs one fake agent whose session makes one commit with `work(git, cwd)`; returns its stderr, or 'committed'.
const attempt = async (work, { setup, words: listed } = {}) => {
  const p = place();
  setup?.(p);
  let said;
  const agent = cliAgent({ repo: p.repo, worktrees: join(p.root, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen: { wordsFile: p.words } },
    ...(listed && { words: async () => listed }),
    run: async (cmd, args, { cwd, env }) => {
      const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { cwd, env, stdio: 'pipe' }).toString();
      try { work(git, cwd); said = { text: 'committed', log: git('log', '--format=%s') }; } catch (e) { said = { text: String(e.stderr), log: git('log', '--format=%s') }; }
      said.marks = existsSync(join(p.root, 'marks')) ? readFileSync(join(p.root, 'marks'), 'utf8') : '';
      return 'RESULT: {"status":"done","result":"done"}';
    } });
  try { await agent.run({ run: 'T-1#1', ticket: { id: 'T-1', body: 'x' } }); } finally { rmSync(p.root, { recursive: true, force: true }); }
  return said;
};

test('a private word in an added line is refused at the commit, naming the file and the word', async () => {
  const { text, log } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'the zebracorn plan\n'); git('add', '.'); git('commit', '-qm', 'add c'); });
  assert.match(text, /refused the commit/, text);
  assert.match(text, /private-words: file c\.txt \(added line\): "zebracorn"/);
  assert.doesNotMatch(log, /add c/, 'no commit was made');
});

test('a private word in a file name is refused at the commit, naming the file name', async () => {
  const { text } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'Zebracorn-notes.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'notes'); });
  assert.match(text, /refused the commit/, text);
  assert.match(text, /file name Zebracorn-notes\.txt: "Zebracorn"/);
});

test('a private word in the message is refused at the commit, naming the message', async () => {
  const { text, log } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'the zebracorn step'); });
  assert.match(text, /refused the commit/, text);
  assert.match(text, /private-words: message: "zebracorn"/);
  assert.doesNotMatch(log, /zebracorn/);
});

test('a key-shaped line is refused at the commit', async () => {
  const { text } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'k.txt'), `token = ghp_${'A'.repeat(36)}\n`); git('add', '.'); git('commit', '-qm', 'k'); });
  assert.match(text, /refused the commit/, text);
  assert.match(text, /secret: file k\.txt \(added line\): a line that looks like a credential/);
});

test('a clean commit passes', async () => {
  const { text, log } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'clean work'); });
  assert.equal(text, 'committed');
  assert.match(log, /clean work/);
});

test('a private repository is not read for private words, but key shapes still are', async () => {
  const clean = await attempt((git, cwd) => { writeFileSync(join(cwd, 'zebracorn.txt'), 'zebracorn\n'); git('add', '.'); git('commit', '-qm', 'zebracorn'); }, { words: [] });
  assert.equal(clean.text, 'committed');
  const key = await attempt((git, cwd) => { writeFileSync(join(cwd, 'k.txt'), `ghp_${'B'.repeat(36)}\n`); git('add', '.'); git('commit', '-qm', 'k'); }, { words: [] });
  assert.match(key.text, /secret: file k\.txt/);
});

test("the repository's own pre-commit and commit-msg hooks still run, and one that refuses stops the commit", async () => {
  // The repository's hooks append to a file outside the worktree; the second one refuses a message that says "nope".
  const setup = ({ root, repo }) => {
    const hooks = join(repo, '.git', 'hooks'); mkdirSync(hooks, { recursive: true });
    for (const [n, body] of [['pre-commit', `echo pre-commit >> '${join(root, 'marks')}'`], ['commit-msg', `echo commit-msg >> '${join(root, 'marks')}'\ngrep -q nope "$1" && exit 1\nexit 0`]]) {
      writeFileSync(join(hooks, n), `#!/bin/sh\n${body}\n`); chmodSync(join(hooks, n), 0o755);
    }
  };
  const ok = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'fine'); }, { setup });
  assert.equal(ok.text, 'committed');
  assert.equal(ok.marks, 'pre-commit\ncommit-msg\n');
  const no = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'nope'); }, { setup });
  assert.notEqual(no.text, 'committed');
  assert.doesNotMatch(no.log, /nope/);
});

test("the guard reads only the run's repository", async () => {
  const { text } = await attempt((git, cwd) => {
    const other = join(cwd, '..', 'other'); mkdirSync(other);
    git('-C', other, 'init', '-q'); writeFileSync(join(other, 'zebracorn.txt'), 'zebracorn\n'); git('-C', other, 'add', '.'); git('-C', other, 'commit', '-qm', 'zebracorn');
  });
  assert.equal(text, 'committed');
});

test('a word list that cannot be read refuses the commit, so nothing passes unread', async () => {
  const { text } = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'clean'); }, { setup: ({ words }) => rmSync(words) });
  assert.match(text, /refused the commit: .*private word list cannot be read/, text);
});

test('a word added by commit -a or by an amend is refused too', async () => {
  const all = await attempt((git, cwd) => { writeFileSync(join(cwd, 'a.txt'), 'zebracorn\n'); git('commit', '-qam', 'all'); });
  assert.match(all.text, /file a\.txt \(added line\): "zebracorn"/, all.text);
  const amend = await attempt((git, cwd) => { writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'c'); git('commit', '--amend', '-qm', 'zebracorn c'); });
  assert.match(amend.text, /message: "zebracorn"/, amend.text);
});
