// What a checkout answers with no call (files, compare), on a real repository with a stand-in for GitHub's API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { exec } from '../adapters/exec.mjs';

useKernel(createKernel);

const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');

// A remote at <dir>/o/r.git and a checkout of it. commit(files, subject) writes and commits; a null text removes the file.
function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'of-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'o', 'r.git'), work = join(root, 'work');
  const git = (...a) => execFileSync('git', a, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, work], { stdio: 'ignore' });
  git('config', 'user.email', 'noreply@example.invalid'); git('config', 'user.name', 't');
  const commit = (files, subject = 'c') => {
    for (const [f, text] of Object.entries(files)) {
      if (text === null) git('rm', '-q', f);
      else { mkdirSync(dirname(join(work, f)), { recursive: true }); writeFileSync(join(work, f), text); git('add', f); }
    }
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  };
  git('checkout', '-q', '-b', 'main');
  commit({ 'a.txt': lines, 'b.txt': 'b', 'docs/changes/one.md': 'one' }, 'start');
  git('push', '-q', 'origin', 'main');
  // A pull request: its head is pushed to refs/pull/<n>/head, as GitHub keeps it.
  const pull = (number, files) => {
    git('checkout', '-q', '-B', `of/${number}`, 'main');
    const sha = commit(files, `work ${number}`);
    git('push', '-q', '-f', 'origin', `HEAD:refs/pull/${number}/head`);
    git('checkout', '-q', 'main');
    return sha;
  };
  const onMain = (files, subject) => { const sha = commit(files, subject); git('push', '-q', 'origin', 'main'); return sha; };
  return { work, git, pull, onMain };
}
// api(path): the parsed answer of a REST read. Git runs for real; every gh path is kept.
function hub(work, api) {
  const asked = [];
  const run = async (cmd, args, opts) => {
    if (cmd === 'git') return exec(cmd, args, opts);
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path ?? args.join(' '));
    return JSON.stringify(api(path));
  };
  return { asked, g: github({ repo: 'o/r', run, cwd: work, base: 'main' }) };
}
const pr = (sha, more = {}) => ({ state: 'open', merged: false, head: { ref: 'of/x', sha, repo: { full_name: 'o/r' } }, base: { ref: 'main', repo: { full_name: 'o/r' } }, ...more });

test('the files of a pull request take the head just read, and a write or a later look reads it again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const w = world(t);
  let head = w.pull(7, { 'a.txt': `${lines}\nmine` });
  const { g, asked } = hub(w.work, path => (/pulls\/7$/.test(path) ? pr(head) : {}));
  const reads = () => asked.filter(p => p === 'repos/o/r/pulls/7').length;
  assert.equal(await g.prState(7), 'open');
  assert.deepEqual(await g.files(7), ['a.txt']);
  assert.equal(reads(), 1, 'the second question takes the first answer');
  assert.equal(await g.prState(7), 'open');
  assert.equal(reads(), 2, 'its state is always read');
  await g.closePr(7, 'done');
  await g.files(7);
  assert.equal(reads(), 3, 'a write ends what was kept');
  t.mock.timers.tick(10_001);
  head = w.pull(7, { 'b.txt': 'mine' });
  assert.deepEqual(await g.files(7), ['b.txt'], 'a later look reads again');
  assert.equal(reads(), 4);
});

test('files are read from git', async t => {
  const w = world(t);
  const head = w.pull(7, { 'a.txt': `${lines}\nmine`, 'docs/changes/one.md': 'mine', 'new name.txt': 'n' });
  const { g, asked } = hub(w.work, () => pr(head));
  assert.deepEqual(await g.files(7), ['a.txt', 'docs/changes/one.md', 'new name.txt']);
  w.onMain({ 'docs/changes/one.md': 'theirs', 'c.txt': 'c' }, 'Add c (#3)');
  assert.deepEqual(await g.files(7), ['a.txt', 'docs/changes/one.md', 'new name.txt'], 'what main gained is not the pull request\'s');
  assert.ok(asked.every(p => p === 'repos/o/r/pulls/7'), asked.join('\n'));
});

test('a checkout of another repository, and a merged pull request, are read from the host', async t => {
  const w = world(t);
  const head = w.pull(7, { 'b.txt': 'mine' });
  const api = path => (/files/.test(path) ? [{ filename: 'host.txt' }] : pr(head, { state: 'closed', merged: true }));
  assert.deepEqual(await hub(w.work, api).g.files(7), ['host.txt']);
  w.git('remote', 'set-url', 'origin', join(dirname(w.work), 'o', 'other.git'));
  assert.deepEqual(await hub(w.work, path => (/files/.test(path) ? [{ filename: 'host.txt' }] : pr(head))).g.files(7), ['host.txt']);
});

test('a direct push is found with git, with no compare asked of the host', async t => {
  const w = world(t);
  const from = w.git('rev-parse', 'HEAD');
  const to = w.onMain({ 'b.txt': 'direct' }, 'pushed by hand');
  const { g, asked } = hub(w.work, () => []);
  assert.deepEqual(await g.strayOnBase(from, to), [to]);
  assert.ok(!asked.some(p => p.includes('compare')), asked.join('\n'));
});

test('the checks of a pull request list check runs past the first 100, so a red one is never missed', async () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ name: `c${i}`, status: 'completed', conclusion: 'success' }));
  const run = async (cmd, args) => {
    const path = args.find(a => a.startsWith('repos/')) ?? '';
    return JSON.stringify(/pulls\/7$/.test(path) ? pr('abc') : /check-runs\?per_page=100&page=2/.test(path) ? { check_runs: [{ name: 'late', status: 'completed', conclusion: 'failure' }] }
      : /check-runs/.test(path) ? { check_runs: /commits\/abc/.test(path) ? many : [] } : /status/.test(path) ? { statuses: [] } : []);
  };
  assert.deepEqual((await github({ repo: 'o/r', run, requiredCheck: 'late' }).checks(7)).failing, ['late']);
});

test('a moved submodule that is set to be ignored is still a changed file, as GitHub lists it', async t => {
  const w = world(t);
  const link = (sha, files = {}) => {
    for (const [f, text] of Object.entries(files)) { writeFileSync(join(w.work, f), text); w.git('add', f); }
    w.git('update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    w.git('commit', '-q', '-m', 'sub');
    return w.git('rev-parse', 'HEAD');
  };
  link('1'.repeat(40), { '.gitmodules': '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' });
  w.git('push', '-q', 'origin', 'main');
  w.git('checkout', '-q', '-b', 'of/7');
  const head = link('2'.repeat(40));
  w.git('push', '-q', 'origin', 'HEAD:refs/pull/7/head');
  w.git('checkout', '-q', 'main');
  link('3'.repeat(40));
  w.git('push', '-q', 'origin', 'main');
  const { g } = hub(w.work, () => pr(head));
  assert.deepEqual(await g.files(7), ['sub']);
});
