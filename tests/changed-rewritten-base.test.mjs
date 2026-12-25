// A branch cut before the base's history was rewritten holds the base's own commits under other ids. Those are no change of the
// branch: an agent that says noChange on it is not refused (live: OSS-2233 failed on every run). A commit of its own still counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
const run = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { ...o, encoding: 'utf8' });
function repos() {
  const root = mkdtempSync(join(tmpdir(), 'of-rewrite-'));
  const origin = join(root, 'origin.git'), work = join(root, 'work');
  const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  git(work, 'checkout', '-q', '-b', 'main');
  const commit = (f, text, msg) => { writeFileSync(join(work, f), text); git(work, 'add', f); git(work, 'commit', '-q', '-m', msg); };
  commit('a.txt', '1', 'first');
  git(work, 'push', '-q', 'origin', 'main');
  commit('b.txt', '2', 'second'); commit('c.txt', '3', 'third');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'branch', 'of/b-cd4a8a25abc2'); // the run's branch, cut from main before the rewrite
  // The base is rewritten: the same changes under new ids (a new date), then main moves on.
  git(work, 'reset', '-q', '--hard', 'HEAD~2');
  for (const [f, t, m] of [['b.txt', '2', 'second'], ['c.txt', '3', 'third']]) { writeFileSync(join(work, f), t); git(work, 'add', f); execFileSync('git', [...ID, 'commit', '-q', '-m', m, '--date', '2020-01-01T00:00:00'], { cwd: work, env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00' } }); }
  commit('d.txt', '4', 'fourth');
  git(work, 'push', '-q', '-f', 'origin', 'main');
  return { work, git, g: github({ repo: 'o/r', run, cwd: work, base: 'main' }) };
}

test('a branch that holds only the old copies of a rewritten base\'s commits has no change', async () => {
  const { g } = repos();
  assert.equal(await g.changed({ branch: 'of/b-cd4a8a25abc2', base: 'main' }), false);
});

test('a commit of its own on that branch is still a change', async () => {
  const { g, git, work } = repos();
  git(work, 'checkout', '-q', 'of/b-cd4a8a25abc2');
  writeFileSync(join(work, 'e.txt'), '5'); git(work, 'add', 'e.txt'); git(work, 'commit', '-q', '-m', 'own work');
  assert.equal(await g.changed({ branch: 'of/b-cd4a8a25abc2', base: 'main' }), true);
});
