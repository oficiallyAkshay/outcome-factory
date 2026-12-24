// A refused agent push names the commit, the field (message, author, file) and the word it hit, and how to clear it:
// a hit in an earlier commit does not clear with a corrective commit, only with a squash.
// The words reach the push only past the commit hooks (src/agent-commit.mjs refuses them when made), so those commits skip them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { screenDiff } from '../src/screen.mjs';

const place = () => {
  const root = mkdtempSync(join(tmpdir(), 'of-push-say-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' }).toString();
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  const words = join(root, 'words.txt'); writeFileSync(words, 'zebracorn\n');
  return { root, repo, words };
};

// Runs one fake agent that makes commits with `work(git, cwd)` and pushes its own branch; returns the push's stderr, or 'pushed'.
const attempt = async work => {
  const { root, repo, words } = place();
  let said;
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen: { wordsFile: words } },
    run: async (cmd, args, { cwd, env }) => {
      const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { cwd, env, stdio: 'pipe' }).toString();
      const shas = work(git, cwd);
      try { git('push', 'origin', 'HEAD:refs/heads/of/T-1'); said = { text: 'pushed', shas }; } catch (e) { said = { text: String(e.stderr), shas }; }
      return 'RESULT: {"status":"done","result":"done"}';
    } });
  try { await agent.run({ run: 'T-1#1', ticket: { id: 'T-1', body: 'x' } }); } finally { rmSync(root, { recursive: true, force: true }); }
  return said;
};
const sha = git => git('rev-parse', '--short=12', 'HEAD').trim();

test('a word in a file of an earlier commit: the refusal names that commit, the file and the word, and says only a squash clears it', async () => {
  const { text, shas } = await attempt((git, cwd) => {
    writeFileSync(join(cwd, 'c.txt'), 'the zebracorn plan\n'); git('add', '.'); git('commit', '--no-verify', '-qm', 'add c');
    const first = sha(git);
    writeFileSync(join(cwd, 'c.txt'), 'the plan\n'); git('add', '.'); git('commit', '-qm', 'take the word out');
    return { first };
  });
  assert.match(text, new RegExp(`commit ${shas.first.slice(0, 7)}`), text);
  assert.match(text, /file c\.txt/);
  assert.match(text, /"zebracorn"/);
  assert.match(text, /earlier commit/);
  assert.match(text, /a new commit cannot clear it/i);
  assert.match(text, /squash/i);
  assert.match(text, /git reset --soft origin\/main/);
});

test('a word in the author of a commit is named as the author, not the message', async () => {
  const { text, shas } = await attempt((git, cwd) => {
    writeFileSync(join(cwd, 'c.txt'), 'clean\n'); git('add', '.'); git('-c', 'user.name=zebracorn', 'commit', '-qm', 'clean work');
    return { tip: sha(git) };
  });
  assert.match(text, new RegExp(`commit ${shas.tip.slice(0, 7)}`), text);
  assert.match(text, /author/);
  assert.doesNotMatch(text, /commit message/);
  assert.match(text, /"zebracorn"/);
  assert.match(text, /amend/i, 'a hit in the newest commit clears by rewriting that commit');
});

test('a word in the message of an earlier commit is named as its message, and a squash clears it', async () => {
  const { text, shas } = await attempt((git, cwd) => {
    writeFileSync(join(cwd, 'c.txt'), '1\n'); git('add', '.'); git('commit', '--no-verify', '-qm', 'the zebracorn step');
    const first = sha(git);
    writeFileSync(join(cwd, 'd.txt'), '2\n'); git('add', '.'); git('commit', '-qm', 'next');
    return { first };
  });
  assert.match(text, new RegExp(`commit ${shas.first.slice(0, 7)}`), text);
  assert.match(text, /message/);
  assert.match(text, /squash/i);
});

test('the screen tells author, committer and message lines apart, and names each line\'s commit', async () => {
  const c = 'a'.repeat(40);
  const diff = `\0${c}\nzebracorn <noreply@example.invalid>\nt <noreply@example.invalid>\nplain\n\0\0\n${['diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -0,0 +1 @@', '+zebracorn'].join('\n')}`;
  const [stop] = await screenDiff(diff, { words: [/zebracorn/] });
  assert.deepEqual(stop.lines.map(l => [l.commit, l.path]), [[c, '(commit author)'], [c, 'f']]);
});
