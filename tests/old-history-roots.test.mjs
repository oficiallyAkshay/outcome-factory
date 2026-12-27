// A branch of an old history of the repository (made again from one clean commit) is never pushed; a normal branch and the badges
// branch still go out; an unreadable remote main stops the push; the clone's old branches then leave refs/heads and refs/remotes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github } from '../adapters/github.mjs';
import { retireOldHistory, checkRoots } from '../src/roots.mjs';
import { mainUnread } from '../src/error-kind.mjs';

// The session that runs this may carry a push guard in its environment: the test repositories take none.
for (const k of Object.keys(process.env)) if (k.startsWith('GIT_CONFIG_')) delete process.env[k];
const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });
const gitIn = cwd => async (...a) => git(cwd, ...a);

// A remote whose main is made again (one new root), and a clone that still holds branches of the old history.
function world() {
  const root = mkdtempSync(join(tmpdir(), 'of-roots-'));
  const origin = join(root, 'origin.git'), old = join(root, 'old'), clone = join(root, 'clone');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  const commit = (cwd, f, msg) => { writeFileSync(join(cwd, f), msg); git(cwd, 'add', f); git(cwd, 'commit', '-q', '-m', msg); };
  execFileSync('git', ['clone', '-q', origin, old], { stdio: 'pipe' });
  git(old, 'checkout', '-q', '-b', 'main'); commit(old, 'a', 'old one'); git(old, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, clone], { stdio: 'pipe' });
  git(clone, 'checkout', '-q', '-b', 'of/OSS-1'); commit(clone, 'b', 'old work');
  // The repository is made again from one clean commit.
  git(old, 'checkout', '-q', '--orphan', 'fresh'); commit(old, 'c', 'new one'); git(old, 'push', '-q', '--force', 'origin', 'fresh:main');
  git(clone, 'fetch', '-q', 'origin');
  return { root, origin, old, clone, commit };
}
const hub = (w, extra = {}) => github({ repo: 'o/r', cwd: w.clone, base: 'main', ...extra });

test('a branch of the old history pushes nothing', async () => {
  const w = world();
  await assert.rejects(hub(w).push({ branch: 'of/OSS-1' }), e => e.kind === 'refused' && e.oldHistory === true && /old history/.test(e.message));
  assert.equal(git(w.old, 'ls-remote', w.origin, 'refs/heads/of/OSS-1').trim(), '');
});

test('a normal branch on the new main and the badges branch with a root of its own still go out', async () => {
  const w = world();
  git(w.clone, 'checkout', '-q', '-B', 'of/OSS-2', 'origin/main'); w.commit(w.clone, 'd', 'work');
  assert.equal(await hub(w).push({ branch: 'of/OSS-2' }), 'of/OSS-2');
  git(w.clone, 'checkout', '-q', '--orphan', 'badges'); w.commit(w.clone, 'e', 'badge');
  assert.equal(await hub(w).push({ branch: 'badges' }), 'badges');
  assert.match(git(w.old, 'ls-remote', w.origin, 'refs/heads/badges'), /badges/);
  // Another name for such a branch is one setting.
  git(w.clone, 'checkout', '-q', '--orphan', 'stats'); w.commit(w.clone, 'f', 'stats');
  await assert.rejects(hub(w).push({ branch: 'stats' }), e => e.oldHistory);
  assert.equal(await hub(w, { ownRootBranches: ['stats'] }).push({ branch: 'stats' }), 'stats');
});

test('a remote main that cannot be read stops the push', async () => {
  const w = world();
  git(w.clone, 'checkout', '-q', '-B', 'of/OSS-3', 'origin/main'); w.commit(w.clone, 'g', 'work');
  git(w.clone, 'remote', 'set-url', 'origin', join(w.root, 'missing.git'));
  await assert.rejects(hub(w).push({ branch: 'of/OSS-3' }));
  await assert.rejects(checkRoots(gitIn(w.clone), { branch: 'of/OSS-3', commit: 'HEAD', main: 'refs/remotes/origin/nothing' }), e => e.kind === 'refused' && e.faultCause === 'remote-main-unread' && /cannot be read/.test(e.message));
});

test('a network fault while the roots are read makes the push wait, with no fault', async () => {
  const sha = 'a'.repeat(40);
  const run = async (cmd, args) => {
    if (args[0] === 'rev-list') throw new Error("git exited 128: fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid");
    return args[0] === 'rev-parse' ? sha : '';
  };
  await assert.rejects(github({ repo: 'o/r', base: 'main', run }).push({ branch: 'of/OSS-5' }), e => e.kind === 'transient' && e.faultCause === undefined && /cannot be read/.test(e.message));
});

test('the clone moves its old branches out of refs/heads and refs/remotes, and keeps the new ones', async () => {
  const w = world();
  git(w.clone, 'checkout', '-q', '--detach');
  git(w.clone, 'branch', 'of/OSS-4', 'origin/main');
  const moved = await retireOldHistory(gitIn(w.clone), { main: 'refs/remotes/origin/main' });
  assert.ok(moved.includes('of/OSS-1'));
  const heads = git(w.clone, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes');
  assert.doesNotMatch(heads, /of\/OSS-1/);
  assert.match(heads, /of\/OSS-4/);
  assert.match(git(w.clone, 'for-each-ref', '--format=%(refname)', 'refs/old-history'), /of\/OSS-1/);
});

test('a remote main that cannot be reached over the network waits and tries again, with no fault and no question', () => {
  const e = mainUnread('of/OSS-4', new Error("git exited 128: fatal: unable to access 'https://example.invalid/r.git/': Could not resolve host: example.invalid"));
  assert.equal(e.kind, 'transient');
  assert.equal(e.faultCause, undefined);
  const other = mainUnread('of/OSS-4', new Error('fatal: not a git repository'));
  assert.equal(other.kind, 'refused');
  assert.equal(other.faultCause, 'remote-main-unread');
});

test('the run record of a connect timeout on port 443 ends transient, with no fault cause and no question', () => {
  const e = mainUnread('of/OSS-4727', new Error("git exited 128: fatal: unable to access 'https://example.invalid/org/repo.git/': Failed to connect to example.invalid port 443 after 21993 ms: Couldn't connect to server"));
  assert.equal(e.kind, 'transient');
  assert.equal(e.faultCause, undefined);
  assert.match(e.message, /remote main cannot be read/);
});

test('the run record of a remote main that cannot be found yet waits and tries again, with no fault and no question', () => {
  const e = mainUnread('of/b-sample', new Error('git exited 128: fatal: couldn\'t find remote ref refs/heads/main'));
  assert.equal(e.kind, 'transient');
  assert.equal(e.faultCause, undefined);
  assert.match(e.message, /remote main cannot be read/);
});
