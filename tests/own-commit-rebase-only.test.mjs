import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitOnMain } from '../adapters/agent/worktree.mjs';

const ID = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Ada', '-c', 'user.email=noreply@example.invalid'];
// Its own git environment: no author or committer value of the process reaches a commit of this file.
const STRAY = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
const clean = extra => { const e = { ...process.env, ...extra }; if (!extra) for (const k of STRAY) delete e[k]; return e; };
const run = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? [...ID, ...args] : args, { ...o, env: { ...clean(), ...o?.env }, encoding: 'utf8' });

// A remote with main; a branch of/b-cd4a8a25abc2 that holds one commit and a merge of main, pushed (the branch GitHub cannot rebase).
function rig({ conflictOnMain = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-own-'));
  const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, env: clean(), encoding: 'utf8' }).trim();
  const remote = join(root, 'remote.git'), work = join(root, 'work'), other = join(root, 'other');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, work);
  writeFileSync(join(work, 'a.txt'), 'base\n'); git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'base'); git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', remote, other);
  writeFileSync(join(other, 'b.txt'), 'main\n'); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'main one'); git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  writeFileSync(join(work, 'a.txt'), 'base\nticket\n'); git(work, 'commit', '-q', '-am', 'ticket work one');
  writeFileSync(join(work, 'c.txt'), 'two\n'); git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'ticket work two');
  git(work, 'fetch', '-q', 'origin');
  git(work, 'merge', '-q', '--no-edit', 'origin/main');
  git(work, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const moveMain = (file = 'd.txt', text = 'later\n') => { writeFileSync(join(other, file), text); git(other, 'add', '.'); git(other, 'commit', '-q', '-m', 'main later'); git(other, 'push', '-q', 'origin', 'HEAD:main'); };
  return { work, git, remote, other, moveMain, head: git(work, 'rev-parse', 'HEAD') };
}
const merges = (git, work) => git(work, 'rev-list', '--merges', 'origin/main..HEAD');

test('a branch with a merge commit becomes one commit on the newest main with the same tree, pushed with a lease', async () => {
  const { work, git, head } = rig();
  assert.ok(merges(git, work));
  const r = await commitOnMain({ cwd: work, branch: 'of/b-cd4a8a25abc2', head, title: 'Add the thing', run });
  assert.deepEqual(r, { same: true });
  assert.equal(merges(git, work), '');
  assert.equal(git(work, 'rev-list', '--count', 'origin/main..HEAD'), '1');
  assert.equal(git(work, 'rev-parse', 'HEAD~1'), git(work, 'rev-parse', 'origin/main'));
  assert.equal(git(work, 'rev-parse', 'HEAD^{tree}'), git(work, 'rev-parse', `${head}^{tree}`));
  assert.equal(git(work, 'log', '-1', '--format=%s|%an|%ae'), 'Add the thing|Ada|noreply@example.invalid');
  git(work, 'fetch', '-q', 'origin');
  assert.equal(git(work, 'rev-parse', 'origin/of/b-cd4a8a25abc2'), git(work, 'rev-parse', 'HEAD'));
});

test('main moved again without a conflict: it is merged in first, so the new commit is on the newest main', async () => {
  const r0 = rig();
  r0.moveMain();
  const r = await commitOnMain({ cwd: r0.work, branch: 'of/b-cd4a8a25abc2', head: r0.head, run });
  assert.deepEqual(r, { same: false });
  assert.equal(r0.git(r0.work, 'rev-list', '--count', 'origin/main..HEAD'), '1');
  assert.equal(r0.git(r0.work, 'rev-parse', 'HEAD~1'), r0.git(r0.work, 'rev-parse', 'origin/main'));
  assert.equal(r0.git(r0.work, 'show', 'HEAD:d.txt'), 'later');
});

test('a branch that moved since the check is not overwritten: before the push, and during it', async () => {
  const a = rig();
  a.git(a.work, 'commit', '-q', '--allow-empty', '-m', 'someone else');
  a.git(a.work, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const there = a.git(a.work, 'rev-parse', 'origin/of/b-cd4a8a25abc2');
  assert.equal(await commitOnMain({ cwd: a.work, branch: 'of/b-cd4a8a25abc2', head: a.head, run }), false);
  assert.equal(a.git(a.work, 'ls-remote', 'origin', 'refs/heads/of/b-cd4a8a25abc2').split(/\s+/)[0], there);

  const b = rig();
  // Another machine pushes after the check, just before the engine's push: the lease refuses it.
  const racing = async (cmd, args, o) => { if (args[0] === 'push') { b.git(b.other, 'fetch', '-q', 'origin', 'of/b-cd4a8a25abc2'); b.git(b.other, 'checkout', '-q', '-B', 'x', 'FETCH_HEAD'); b.git(b.other, 'commit', '-q', '--allow-empty', '-m', 'raced'); b.git(b.other, 'push', '-q', 'origin', 'HEAD:of/b-cd4a8a25abc2'); } return run(cmd, args, o); };
  const raced = b.git(b.work, 'rev-parse', 'HEAD');
  await assert.rejects(commitOnMain({ cwd: b.work, branch: 'of/b-cd4a8a25abc2', head: b.head, run: racing }), /stale info|rejected/);
  assert.equal(b.git(b.work, 'rev-parse', 'HEAD'), raced, 'the local branch is as it was checked');
  assert.notEqual(b.git(b.work, 'ls-remote', 'origin', 'refs/heads/of/b-cd4a8a25abc2').split(/\s+/)[0], raced);
  assert.equal(b.git(b.other, 'log', '-1', '--format=%s'), 'raced');
});

test('a real conflict with a newer main is left to the build: nothing changes', async () => {
  const r = rig();
  r.git(r.other, 'pull', '-q', 'origin', 'main');
  writeFileSync(join(r.other, 'c.txt'), 'other\n'); r.git(r.other, 'add', '.'); r.git(r.other, 'commit', '-q', '-m', 'clash'); r.git(r.other, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(await commitOnMain({ cwd: r.work, branch: 'of/b-cd4a8a25abc2', head: r.head, run }), false);
  assert.equal(r.git(r.work, 'rev-parse', 'HEAD'), r.head);
  assert.equal(r.git(r.work, 'status', '--porcelain'), '');
});

// The machine's git of the runner needs an identity (a CI runner has none): give one for the call and put the old values back.
const withIdentity = async fn => {
  const put = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' }, was = Object.fromEntries(Object.keys(put).map(k => [k, process.env[k]]));
  Object.assign(process.env, put);
  try { return await fn(); } finally { for (const k of Object.keys(put)) was[k] === undefined ? delete process.env[k] : process.env[k] = was[k]; }
};

// The wait that GitHub refuses ("This branch can't be rebased"): where only rebase merges are allowed the engine acts alone.
const refused = args => withIdentity(() => refusedRun(args));
async function refusedRun({ rebaseOnly, work, head, git }) {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'agent', kind: 'code', run: 'noop' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'agent' }] };
  const waits = { merged: async () => { throw Object.assign(new Error("This branch can't be rebased (mergePullRequest)"), { kind: 'refused', noRebase: true, pr: 7, head, title: 'Add the thing' }); } };
  const pushes = [];
  const github = { rebaseOnly: async () => rebaseOnly, push: async ({ branch, lease }) => { pushes.push(lease); git(work, 'push', `--force-with-lease=refs/heads/${branch}:${lease}`, 'origin', `refs/heads/${branch}`); } };
  const r = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), code: { noop: () => 1 }, waits, adapters: { agent: { dir: async () => work }, github } });
  return { db, r, pushes };
}

test('rebase-only repository: the engine makes the one commit, with no agent step, and the step waits to merge', async () => {
  const { work, git, head } = rig();
  const { db, r, pushes } = await refused({ rebaseOnly: true, work, head, git });
  assert.equal(r.state, 'waiting');
  assert.equal(db.entries('T-1', 'instruction').length, 0, 'no send-back to an agent');
  assert.deepEqual(pushes, [head]);
  assert.equal(merges(git, work), '');
  assert.equal(git(work, 'rev-list', '--count', 'origin/main..HEAD'), '1');
  assert.equal(git(work, 'rev-parse', 'HEAD^{tree}'), git(work, 'rev-parse', `${head}^{tree}`));
});

test('a repository that allows squash merges is untouched by the engine commit, and a conflict still goes to the agent path', async () => {
  const a = rig();
  const squash = await refused({ rebaseOnly: false, work: a.work, head: a.head, git: a.git });
  assert.deepEqual(squash.pushes, []);
  assert.equal(a.git(a.work, 'rev-parse', 'HEAD'), a.head);
  assert.equal(squash.r.state, 'failed'); // the failure goes on to the diagnosis (src/diagnose.mjs), as before
  assert.match(squash.r.error, /can't be rebased/);

  const b = rig();
  b.git(b.other, 'pull', '-q', 'origin', 'main');
  writeFileSync(join(b.other, 'c.txt'), 'other\n'); b.git(b.other, 'add', '.'); b.git(b.other, 'commit', '-q', '-m', 'clash'); b.git(b.other, 'push', '-q', 'origin', 'HEAD:main');
  const conflict = await refused({ rebaseOnly: true, work: b.work, head: b.head, git: b.git });
  assert.deepEqual(conflict.pushes, []);
  assert.equal(b.git(b.work, 'rev-parse', 'HEAD'), b.head);
  assert.equal(conflict.r.state, 'failed');
  assert.match(conflict.db.entries('T-1', 'finding')[0].body.error, /moved since the check, or main conflicts/);
});
