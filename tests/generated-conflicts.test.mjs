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
  git(work, 'checkout', '-q', '-b', 'of/T-1');
  for (const f of files) writeFileSync(join(work, f), 'base\nticket\n');
  git(work, 'commit', '-q', '-am', 'ticket'); git(work, 'push', '-q', 'origin', 'of/T-1');
  return { work, git };
}
const run = async (cmd, args, o) => execFileSync(cmd, cmd === 'git' ? ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args] : args, { ...o, encoding: 'utf8' });

test('a conflict only in generated files is settled without a session: main\'s lock file, regenerated, and a union changelog', async () => {
  const { work, git } = conflicted(['package-lock.json', 'CHANGELOG.md']);
  const generated = [{ name: 'package-lock.json', take: 'main', run: 'echo regenerated >> package-lock.json' }, { name: 'CHANGELOG.md', take: 'union' }];
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/T-1', generated, run }), true);
  assert.equal(readFileSync(join(work, 'package-lock.json'), 'utf8'), 'base\nmain\nregenerated\n');
  assert.equal(readFileSync(join(work, 'CHANGELOG.md'), 'utf8'), 'base\nticket\nmain\n');
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/T-1')); // pushed
});

test('a conflict in any other file is left to the session: the merge is undone', async () => {
  const { work, git } = conflicted(['CHANGELOG.md', 'app.js']);
  const head = git(work, 'rev-parse', 'HEAD');
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/T-1', run }), false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.equal(git(work, 'status', '--porcelain'), '');
});

test('a run whose pull request conflicts only in generated files goes on waiting, with no redo for the session', async () => {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const { work, git } = conflicted(['CHANGELOG.md']);
  // The runner settles with the machine's git: give it an identity, as a real host has (a CI runner has none).
  for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' })) process.env[k] ??= v;
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'tracker', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const runbook = { id: 'build', steps: [{ id: 'agent', kind: 'code', run: 'noop' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'agent' }] };
  const waits = { merged: async () => { throw Object.assign(new Error('merge conflict'), { conflict: true, kind: 'conflict' }); } };
  const r = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), code: { noop: () => 1 }, waits, adapters: { agent: { dir: async () => work }, github: { push: async ({ branch }) => git(work, 'push', 'origin', `refs/heads/${branch}`) } } });
  assert.equal(r.state, 'waiting');
  assert.equal(db.entries('T-1', 'instruction').length, 0);
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/T-1'));
});

test('a worktree the agent moved to another branch is not settled or pushed', async () => {
  const { work, git } = conflicted(['CHANGELOG.md']);
  git(work, 'checkout', '-q', '-b', 'production');
  const head = git(work, 'rev-parse', 'HEAD');
  assert.equal(await settleGenerated({ cwd: work, branch: 'of/T-1', run }), false);
  assert.equal(git(work, 'rev-parse', 'HEAD'), head);
  assert.throws(() => git(work, 'rev-parse', '--verify', 'origin/production'));
});

const ident = () => { for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' })) process.env[k] ??= v; };
async function conflictRun(work, adapters, rules) {
  const { open } = await import('../src/db.mjs');
  const { runJob } = await import('../src/runner.mjs');
  ident();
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
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'origin/of/T-1'));
});

test('a settle whose push fails is recorded as a finding with the reason, not swallowed', async () => {
  const { work } = conflicted(['CHANGELOG.md']);
  const { db } = await conflictRun(work, { agent: { dir: async () => work }, github: { push: async () => { throw new Error('the diff cannot be read: boom'); } } });
  const found = db.entries('T-1', 'finding').filter(x => x.key.startsWith('settle-failed:'));
  assert.equal(found.length, 1);
  assert.match(found[0].body.error, /boom/);
});
