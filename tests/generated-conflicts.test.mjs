import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settleGenerated } from '../adapters/agent/worktree.mjs';

// A remote with main, and a clone on a ticket branch that conflicts with main in the named files.
function conflicted(files) {
  const root = mkdtempSync(join(tmpdir(), 'of-gen-'));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { cwd, encoding: 'utf8' });
  const remote = join(root, 'remote.git'), work = join(root, 'work'), other = join(root, 'other');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, work);
  for (const f of files) writeFileSync(join(work, f), 'base\n');
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'base'); git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', remote, other);
  for (const f of files) writeFileSync(join(other, f), 'base\nmain\n');
  git(other, 'commit', '-q', '-am', 'main'); git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  for (const f of files) writeFileSync(join(work, f), 'base\nticket\n');
  git(work, 'commit', '-q', '-am', 'ticket'); git(work, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  return { work, git };
}
const run = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args] : args, { ...o, encoding: 'utf8' });

test('a conflict only in generated files is settled without a session: main\'s lock file, regenerated, and a union changelog', async () => {
  const { work, git } = conflicted(['package-lock.json', 'CHANGELOG.md']);
  const generated = [{ name: 'package-lock.json', take: 'main', run: 'echo regenerated >> package-lock.json' }, { name: 'CHANGELOG.md', take: 'union' }];
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', generated, run }), true);
  assert.equal(readFileSync(join(work, 'package-lock.json'), 'utf8'), 'base\nmain\nregenerated\n');
  assert.equal(readFileSync(join(work, 'CHANGELOG.md'), 'utf8'), 'base\nticket\nmain\n');
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2')); // pushed
});

test('a conflict in any other file is left to the session: the merge is undone', async () => {
  const { work, git } = conflicted(['CHANGELOG.md', 'app.js']);
  const head = git(work, 'rev-parse', 'HEAD');
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', run }), false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.equal(git(work, 'status', '--porcelain'), '');
});

test('a run whose pull request conflicts only in generated files goes on waiting, with no redo for the session', () => withIdentity(async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const { work, git } = conflicted(['CHANGELOG.md']);
  // The runner settles with the machine's git: give it an identity, as a real host has (a CI runner has none).
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'agent', kind: 'code', run: 'noop' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'agent' }] };
  const waits = { merged: async () => { throw Object.assign(new Error('merge conflict'), { conflict: true, kind: 'conflict' }); } };
  const r = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), code: { noop: () => 1 }, waits, adapters: { agent: { dir: async () => work }, github: { push: async ({ branch }) => git(work, 'push', 'origin', `refs/heads/${branch}`) } } });
  assert.equal(r.state, 'waiting');
  assert.equal(db.entries('T-1', 'instruction').length, 0);
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2'));
}));

test('a worktree the agent moved to another branch is not settled or pushed', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  git(work, 'checkout', '-q', '-b', 'production');
  const head = git(work, 'rev-parse', 'HEAD');
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', run }), false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.throws(() => git(work, 'rev-parse', '--verify', 'origin/production'));
});

// The machine's git of the runner needs an identity (a CI runner has none): give one for the call and put the old values back.
const withIdentity = async fn => {
  const put = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' }, was = Object.fromEntries(Object.keys(put).map(k => [k, process.env[k]]));
  Object.assign(process.env, put);
  try { return await fn(); } finally { for (const k of Object.keys(put)) was[k] === undefined ? delete process.env[k] : process.env[k] = was[k]; }
};
const conflictRun = (...a) => withIdentity(() => conflictRunBody(...a));
async function conflictRunBody(work, adapters, rules) {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'agent', kind: 'code', run: 'noop' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'agent' }] };
  const waits = { merged: async () => { throw Object.assign(new Error('merge conflict'), { conflict: true, kind: 'conflict' }); } };
  const r = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), code: { noop: () => 1 }, waits, adapters, rules });
  return { db, r };
}

// The agent base is configured as the worktree names it (`origin/main`): the screened push must read it as main.
test('a settled changelog conflict is pushed through the real screened push when the agent base is written origin/main', async () => {
  const { github } = await import('../adapters/github.mjs');
  const { screened } = await import('../src/engine.mjs');
  const { work, git } = conflicted(['CHANGELOG.md']);
  const hub = github({ cwd: work, base: 'origin/main' });
  hub.visibility = async () => 'private';
  const { db, r } = await conflictRun(work, screened({ agent: { dir: async () => work }, github: hub }, { screen: {} }), { agentBase: 'origin/main' });
  assert.equal(db.entries('T-1', 'finding').filter(x => x.key.startsWith('settle-failed:')).length, 0);
  assert.equal(r.state, 'waiting');
  assert.equal(db.entries('T-1', 'instruction').length, 0);
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2'));
});

test('a settle whose push fails is recorded as a finding with the reason, not swallowed', async () => {
  const { work } = conflicted(['CHANGELOG.md']);
  const { db } = await conflictRun(work, { agent: { dir: async () => work }, github: { push: async () => { throw new Error('the diff cannot be read: boom'); } } });
  const found = db.entries('T-1', 'finding').filter(x => x.key.startsWith('settle-failed:'));
  assert.equal(found.length, 1);
  assert.match(found[0].body.error, /boom/);
});

// Replay of a run that stopped on a push the screen refused: the engine's own push of the settled branch was refused for a private
// host name. That is no conflict: the build is sent back once with the screen's words, and the run asks no one.
test('a settle whose push the screen refuses sends the build back with the screen\'s words, with no conflict code and no question', async () => {
  // The remote is a plain repository whose main moved after the ticket branch was cut; the clone only fetches, and the push is the hub's.
  const root = mkdtempSync(join(tmpdir(), 'of-gen-')), remote = join(root, 'remote'), work = join(root, 'work');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a], { cwd, encoding: 'utf8' });
  git(root, 'init', '-q', '-b', 'main', remote);
  writeFileSync(join(remote, 'CHANGELOG.md'), 'base\n'); git(remote, 'add', '.'); git(remote, 'commit', '-q', '-m', 'base');
  git(remote, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2'); writeFileSync(join(remote, 'CHANGELOG.md'), 'base\nticket\n'); git(remote, 'commit', '-q', '-am', 'ticket');
  git(remote, 'checkout', '-q', 'main'); writeFileSync(join(remote, 'CHANGELOG.md'), 'base\nmain\n'); git(remote, 'commit', '-q', '-am', 'main');
  git(root, 'clone', '-q', '-b', 'of/b-cd4a8a25abc2', remote, work);
  const refused = Object.assign(new Error('git exited 1: spillproof pre-push: refused: hostname x1 - private host name found'), { faultCause: 'push-screen-refused', sendBack: 'The push screen refused the branch: private host name found. Use a placeholder host.' });
  const { db, r } = await conflictRun(work, { agent: { dir: async () => work }, github: { push: async () => { throw refused; } } });
  assert.equal(r.redo, 'agent', JSON.stringify(r));
  assert.match(db.entries('T-1', 'instruction')[0].body.text, /placeholder host/);
  assert.ok(!db.keyed('fault:').some(e => e.body?.code === 'update-conflict'));
  assert.equal(db.entries('T-1', 'question').length, 0);
});

// Where only rebase merges are allowed, GitHub refuses a branch that holds a merge commit ("This branch can't be rebased").
const merges = (git, work) => git(work, 'rev-list', '--merges', 'origin/main..HEAD').trim();
const subjects = (git, work) => git(work, 'log', '--format=%s', 'origin/main..HEAD').trim().split('\n');

test('only rebase merges allowed: a generated-file conflict is settled with no merge commit, on top of the newest main', async () => {
  const { work, git } = conflicted(['package-lock.json', 'CHANGELOG.md']);
  const generated = [{ name: 'package-lock.json', take: 'main', run: 'echo regenerated >> package-lock.json' }, { name: 'CHANGELOG.md', take: 'union' }];
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', generated, run, rebase: true }), true);
  assert.equal(merges(git, work), '', 'no merge commit on the branch');
  assert.equal(git(work, 'rev-parse', 'HEAD~1'), git(work, 'rev-parse', 'origin/main'), 'the branch\'s commit sits on the newest main');
  assert.equal(readFileSync(join(work, 'package-lock.json'), 'utf8'), 'base\nmain\nregenerated\n');
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2')); // pushed over the old head
});

test('only rebase merges allowed: both sides of a changelog conflict are kept, and no commit of the branch is lost', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  writeFileSync(join(work, 'feature.js'), 'one\n'); git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'second');
  // An earlier settle merged main in: the rebase drops that merge commit and keeps every commit of the branch's own.
  git(work, 'fetch', '-q', 'origin');
  assert.throws(() => git(work, 'merge', '-q', '--no-edit', 'origin/main'));
  writeFileSync(join(work, 'CHANGELOG.md'), 'base\nticket\nmain\n'); git(work, 'commit', '-q', '-am', 'merge main');
  writeFileSync(join(work, 'CHANGELOG.md'), 'base\nticket\nmain\nthird\n'); git(work, 'commit', '-q', '-am', 'third');
  git(work, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', run, rebase: true }), true);
  assert.equal(merges(git, work), '');
  assert.deepEqual(subjects(git, work), ['third', 'second', 'ticket']);
  const log = readFileSync(join(work, 'CHANGELOG.md'), 'utf8');
  for (const line of ['ticket', 'third', 'main']) assert.match(log, new RegExp(`^${line}$`, 'm'), `the changelog keeps "${line}"`);
  assert.equal(readFileSync(join(work, 'feature.js'), 'utf8'), 'one\n');
});

test('only rebase merges allowed: the push leases the head it read, so a branch that moved meanwhile is not overwritten', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  const remote = git(work, 'remote', 'get-url', 'origin').trim();
  const moved = async (cmd, args, o) => {
    if (cmd === 'git' && args[0] === '-c' && args.includes('rebase') && !args.includes('--continue')) {
      const other = join(work, '..', 'mover');
      git(join(work, '..'), 'clone', '-q', '-b', 'of/b-cd4a8a25abc2', remote, other);
      writeFileSync(join(other, 'late.txt'), 'late\n'); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'late'); git(other, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
    }
    return run(cmd, args, o);
  };
  await assert.rejects(settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', run: moved, rebase: true }), /stale info|rejected/);
  assert.equal(git(work, 'ls-remote', 'origin', 'refs/heads/of/b-cd4a8a25abc2').split(/\s+/)[0], git(join(work, '..', 'mover'), 'rev-parse', 'HEAD').trim());
});

test('a repository that allows merge commits settles with a merge as before, and the engine\'s merge commit is told', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  const told = [];
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/b-cd4a8a25abc2', run, merged: c => told.push(c) }), true);
  assert.notEqual(merges(git, work), '');
  assert.deepEqual(told, [git(work, 'rev-parse', 'HEAD').trim()]);
});

test('main moves after the one-commit send-back where only rebase merges are allowed: the engine settles with no merge commit and asks no one', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  const pushed = [];
  const hub = { rebaseOnly: async () => true, push: async ({ branch, lease }) => { pushed.push(lease); git(work, 'push', `--force-with-lease=refs/heads/${branch}:${lease ?? ''}`, 'origin', `HEAD:refs/heads/${branch}`); } };
  const before = git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2').trim();
  const { db, r } = await conflictRun(work, { agent: { dir: async () => work }, github: hub });
  assert.equal(r.state, 'waiting');
  assert.equal(db.entries('T-1', 'instruction').length, 0, 'no send-back used');
  assert.equal(db.entries('T-1', 'question').length, 0, 'no question to the owner');
  assert.deepEqual(pushed, [before], 'pushed with a lease on the head it read');
  assert.equal(merges(git, work), '');
  assert.equal(db.keyed('settled-merge:').length, 0);
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2'));
});
