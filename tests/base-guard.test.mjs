// The base branch is guarded on both sides. An agent step whose session pushes to the base itself (a hook skipped with
// --no-verify) stops the run with a fault. A pull request that is behind the base is brought up to date (GitHub's update
// merge) and merged once its required check passes: that merge head is accepted as the engine's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github as realGithub, MERGE_LATER, useKernel } from '../adapters/github.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...a) => execFileSync('git', [...ID, ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });
const plenty = { resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } };

// A bare remote with main, and a clone for the engine and one for each other writer.
function repos() {
  const root = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  const clone = name => { const d = join(root, name); execFileSync('git', ['clone', '-q', origin, d], { stdio: 'pipe' }); return d; };
  const commit = (cwd, f, text, msg) => { writeFileSync(join(cwd, f), text); git(cwd, 'add', f); git(cwd, 'commit', '-q', '-m', msg); };
  const seed = clone('seed');
  git(seed, 'checkout', '-q', '-b', 'main');
  commit(seed, 'a.txt', '1\n', 'first');
  git(seed, 'push', '-q', 'origin', 'main');
  return { origin, clone, commit, tip: ref => git(seed, 'ls-remote', origin, ref).split(/\s+/)[0] };
}

// gh answered by a function of the call; git runs for real in the engine's clone.
const adapter = (cwd, answer) => {
  const calls = [];
  const run = async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    const r = await answer(line);
    return r == null ? '' : typeof r === 'string' ? r : JSON.stringify(r);
  };
  return { calls, g: github({ repo: 'o/r', run, cwd, base: 'main' }) };
};

test('base-guard: an agent step that pushes to the base with --no-verify stops the run with a fault', async () => {
  const { clone, commit } = repos();
  const engine = clone('engine'), agentDir = clone('agent');
  const { g } = adapter(engine, line => {
    if (line.includes('/compare/')) return { status: 'ahead', commits: [{ sha: line.split('...')[1] }] };
    if (line.includes('/pulls')) return []; // no pull request holds the commit
    return null;
  });
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = { run: async () => {
    commit(agentDir, 'b.txt', '2\n', 'straight to main');
    git(agentDir, 'push', '-q', '--no-verify', 'origin', 'HEAD:main');
    return { status: 'done' };
  } };
  const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
  assert.equal(res.state, 'failed');
  assert.equal(res.kind, 'fatal');
  assert.match(res.error, /base branch moved during agent step code without a merged pull request/);
  assert.equal(res.cause, 'base-moved', 'the cause code, not unknown');
  assert.ok(db.alarms('T-1').some(a => /without a merged pull request/.test(a.text)), 'a fault is raised on the ticket');
});

test('base-guard: a base moved only by merged pull requests during an agent step is no fault', async () => {
  const { clone, commit } = repos();
  const engine = clone('engine'), other = clone('other');
  const { g } = adapter(engine, line => {
    if (line.includes('/compare/')) return { status: 'ahead', commits: [{ sha: line.split('...')[1] }] };
    if (line.includes('/pulls')) return [{ number: 5, merged_at: '2026-12-18T00:00:00Z' }];
    return null;
  });
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = { run: async () => { commit(other, 'b.txt', '2\n', 'a merged pull request'); git(other, 'push', '-q', 'origin', 'HEAD:main'); return { status: 'done' }; } };
  const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
  assert.equal(res.state, 'done');
});

// Live, 2026-12-19: a pull request merged at 09:18:26 and the commit's pull request list, read at 09:18:28, was still empty.
test('base-guard: a merge commit GitHub has not linked to its pull request yet is no fault; a message that only names one is', async () => {
  const { g } = adapter(mkdtempSync(join(tmpdir(), 'of-base-guard-')), line => {
    if (line.includes('/compare/')) return { status: 'ahead', commits: [
      { sha: 'm1', commit: { message: 'Split the upkeep (#4709)\n\nbody' } },
      { sha: 'm2', commit: { message: 'A push that names a merged pull request (#4709)' } },
      { sha: 'm3', commit: { message: 'straight to main' } }] };
    if (/\/commits\/\w+\/pulls/.test(line)) return []; // not linked yet
    if (line.includes('/pulls/4709')) return { number: 4709, merged_at: '2026-12-19T09:18:26Z', merge_commit_sha: 'm1' };
    return null;
  });
  assert.deepEqual(await g.strayOnBase('aaa', 'm3'), ['m2', 'm3']);
});

test('base-guard: a commit that is the merge commit of a merged pull request is no fault, though its link and message do not say so', async () => {
  const { g } = adapter(mkdtempSync(join(tmpdir(), 'of-base-guard-')), line => {
    if (line.includes('/compare/')) return { status: 'ahead', commits: [{ sha: 'r1', commit: { message: 'Rebased, no number' } }, { sha: 'r2', commit: { message: 'straight to main' } }] };
    if (/\/commits\/\w+\/pulls/.test(line)) return []; // not linked yet
    if (line.includes('/pulls?state=closed')) return [{ number: 7, merged_at: '2026-12-24T01:00:00Z', merge_commit_sha: 'r1' }, { number: 8, merged_at: null, merge_commit_sha: 'r2' }];
    return null;
  });
  assert.deepEqual(await g.strayOnBase('aaa', 'r2'), ['r2']);
});

test('base-guard: a force-push or a deleted base is stray as a whole', async () => {
  const { g } = adapter(mkdtempSync(join(tmpdir(), 'of-base-guard-')), line => (line.includes('/compare/') ? { status: 'diverged', commits: [] } : null));
  assert.deepEqual(await g.strayOnBase('aaa', 'bbb'), ['bbb']);
  assert.deepEqual(await g.strayOnBase('aaa', null), ['aaa']);
});

test('base-guard: a pull request behind main is brought up to date, then merged once the gate passes', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  commit(other, 'c.txt', '3\n', 'another merge'); // main moves on: the pull request is behind
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  let phase = 'behind';
  const gate = { pending: { __typename: 'CheckRun', name: 'gate', status: 'IN_PROGRESS' }, green: { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' } };
  const { g, calls } = adapter(engine, line => {
    const head = tip('refs/heads/of/b-cd4a8a25abc2');
    if (line.includes('/update-branch')) { // what GitHub does: merge the base into the head branch
      git(host, 'fetch', '-q', 'origin');
      git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
      git(host, 'merge', '-q', '--no-edit', 'origin/main');
      git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
      phase = 'pending';
      return '';
    }
    if (line.includes('pr merge')) { phase = 'merged'; return ''; }
    if (line.includes('mergeable,mergeStateStatus')) return { title: 'Do it', baseRefName: 'main', isCrossRepository: false, changedFiles: 1, state: phase === 'merged' ? 'MERGED' : 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: phase === 'behind' ? 'BEHIND' : 'BLOCKED', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, statusCheckRollup: [phase === 'pending' ? gate.pending : gate.green] };
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [phase === 'pending' ? gate.pending : gate.green] };
    if (line.includes('/compare/')) return { files: [], commits: [] }; // no file of main is shared with the pull request
    if (line.includes('--json baseRefName,headRefOid')) return { baseRefName: 'main', headRefOid: 'abc' };
    if (line.includes('--json files')) return { files: [{ path: 'b.txt' }] };
    if (line.includes('commits/main/check-runs')) return { check_runs: [] };
    if (line.startsWith('gh api repos/o/r') && !line.includes('/', 'gh api repos/o/r'.length)) return { allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false };
    return null;
  });
  const before = tip('refs/heads/of/b-cd4a8a25abc2');
  const wait = builtins({ github: g }, { requiredCheck: 'gate' }).waits['github.pr.merged'];
  const db = open(':memory:'); db.setPr('T-1#1', 9);
  db.upsertTicket({ id: 'T-1', source: 'test', intent: 'open' });
  const ctx = { db, run: 'T-1#1', ticket: { id: 'T-1', title: 'Do it' }, outputs: { pr: { pr: 'https://github.com/o/r/pull/9' }, merge: MERGE_LATER }, step: {} };
  assert.equal(await wait(ctx), false, 'behind: updated, not merged');
  const updated = tip('refs/heads/of/b-cd4a8a25abc2');
  assert.notEqual(updated, before);
  assert.equal(await wait(ctx), false, 'the gate still runs: not merged');
  assert.ok(!calls.some(c => c.includes('pr merge')));
  phase = 'green'; // the gate passes on the updated head
  assert.equal(await wait(ctx), false, 'green: merged now, the next look sees it');
  const merge = calls.find(c => c.includes('pr merge'));
  assert.ok(merge?.includes(`--match-head-commit ${updated}`), merge);
  assert.equal(await wait(ctx), true);
});

// The run record of a live fault, 2026-12-22: the step build/merged broke 4 times with "its head ... is not the commit the engine
// pushed". Main moved three times while the checks ran, so GitHub's update put three merges of main on the engine's push, and
// the merge took only one such merge as the engine's own.
// The same with two updates: one more merge than the single update the merge took before.
for (const times of [2, 3]) test(`base-guard: a pull request that fell behind main ${times} times is brought up to date each time, then merged with no fault`, async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const pushed = tip('refs/heads/of/b-cd4a8a25abc2');
  let moves = 0;
  const moveMain = () => { git(other, 'pull', '-q', 'origin', 'main'); commit(other, `m${++moves}.txt`, `${moves}\n`, `another merge ${moves}`); git(other, 'push', '-q', 'origin', 'HEAD:main'); };
  moveMain();
  let phase = 'behind';
  const green = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const { g, calls } = adapter(engine, line => {
    const head = tip('refs/heads/of/b-cd4a8a25abc2');
    if (line.includes('/update-branch')) {
      git(host, 'fetch', '-q', 'origin');
      git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
      git(host, 'merge', '-q', '--no-edit', 'origin/main');
      git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
      phase = 'green';
      return '';
    }
    if (line.includes('pr merge')) { phase = 'merged'; return ''; }
    if (line.includes('mergeable,mergeStateStatus')) return { title: 'Do it', baseRefName: 'main', isCrossRepository: false, changedFiles: 1, state: phase === 'merged' ? 'MERGED' : 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: phase === 'behind' ? 'BEHIND' : 'BLOCKED', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, statusCheckRollup: [green] };
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [green] };
    if (line.includes('/compare/')) return { files: [], commits: [] }; // no file of main is shared with the pull request
    if (line.includes('--json baseRefName,headRefOid')) return { baseRefName: 'main', headRefOid: 'abc' };
    if (line.includes('--json files')) return { files: [{ path: 'b.txt' }] };
    if (line.includes('commits/main/check-runs')) return { check_runs: [] };
    if (line.startsWith('gh api repos/o/r') && !line.includes('/', 'gh api repos/o/r'.length)) return { allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false };
    return null;
  });
  const wait = builtins({ github: g }, { requiredCheck: 'gate' }).waits['github.pr.merged'];
  const db = open(':memory:'); db.setPr('T-1#1', 9);
  db.upsertTicket({ id: 'T-1', source: 'test', intent: 'open' });
  const ctx = { db, run: 'T-1#1', ticket: { id: 'T-1', title: 'Do it' }, outputs: { pr: { pr: 'https://github.com/o/r/pull/9' }, merge: MERGE_LATER }, step: {} };
  for (let i = 1; i <= times; i++) {
    assert.equal(await wait(ctx), false, `behind ${i}: updated, not merged`);
    if (i < times) { moveMain(); phase = 'behind'; } // main moves again before the merge
  }
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  assert.equal(git(engine, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), pushed, 'the engine still holds its own push');
  assert.equal(git(host, 'rev-list', '--merges', '--count', `${pushed}..${head}`).trim(), String(times), 'that many merges of main sit on the push');
  assert.equal(calls.filter(c => c.includes('/update-branch')).length, times);
  assert.equal(await wait(ctx), false, 'green: merged now, the next look sees it');
  const merge = calls.find(c => c.includes('pr merge'));
  assert.ok(merge?.includes(`--match-head-commit ${head}`), merge);
  assert.equal(await wait(ctx), true);
  assert.equal(db.openQuestion('T-1'), null, 'no question to the owner');
  assert.deepEqual(db.alarms('T-1'), [], 'and no alarm on the ticket');
});

// What is on top of the engine's push is taken, whoever made it and wherever it sits; the checks judge it.
test('base-guard: a changed merge under a clean update of the branch is no moved head', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  git(host, 'merge', '-q', '--no-commit', 'origin/main');
  writeFileSync(join(host, 'evil.txt'), 'x\n'); git(host, 'add', 'evil.txt'); git(host, 'commit', '-q', '--no-edit');
  commit(other, 'd.txt', '4\n', 'one more merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'merge', '-q', '--no-edit', 'origin/main'); // a clean update on top of the changed one
  git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [] } : null));
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.some(c => c.includes('pr merge') && c.includes(`--match-head-commit ${head}`)), 'it merges, pinned to that head');
});

// Anywhere on the way from the head down to the engine's push: under the updates, between them or on top of them.
for (const way of [
  ['foreign', 'update', 'update'], ['update', 'foreign', 'update'], ['update', 'update', 'foreign'],
  ['update', 'changed', 'update'], ['update', 'update', 'changed'], ['update', 'update', 'update', 'foreign'],
]) test(`base-guard: a head built as ${way.join(', ')} on the engine's push is no moved head`, async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  way.forEach((step, i) => {
    if (step === 'foreign') return commit(host, `f${i}.txt`, 'x\n', 'not the engine\'s'); // a commit pushed on the branch
    commit(other, `m${i}.txt`, `${i}\n`, `another merge ${i}`);
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    git(host, 'fetch', '-q', 'origin');
    if (step === 'update') return git(host, 'merge', '-q', '--no-edit', 'origin/main');
    git(host, 'merge', '-q', '--no-commit', 'origin/main'); // a merge of main with a change slipped in by hand
    writeFileSync(join(host, 'evil.txt'), 'x\n'); git(host, 'add', 'evil.txt'); git(host, 'commit', '-q', '--no-edit');
  });
  git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [] } : null));
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.some(c => c.includes('pr merge') && c.includes(`--match-head-commit ${head}`)), 'it merges, pinned to that head');
});

test('base-guard: a merge of main with a change in it on the engine\'s push is no moved head', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  // Someone merges main and slips a change into the merge commit.
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  git(host, 'merge', '-q', '--no-commit', 'origin/main');
  writeFileSync(join(host, 'evil.txt'), 'x\n'); git(host, 'add', 'evil.txt'); git(host, 'commit', '-q', '--no-edit');
  git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [] } : null));
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.some(c => c.includes('pr merge') && c.includes(`--match-head-commit ${head}`)), 'it merges, pinned to that head');
});

test('base-guard: where only rebase merges are allowed, a pull request behind main is rebased, never merged, and that head merges', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  let phase = 'behind';
  const green = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' };
  const { g, calls } = adapter(engine, line => {
    const head = tip('refs/heads/of/b-cd4a8a25abc2');
    if (line.includes('/update-branch')) {
      if (!line.includes('update_method=rebase')) throw new Error('a merge update: GitHub could not rebase-merge this branch');
      git(host, 'fetch', '-q', 'origin');
      git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
      git(host, 'rebase', '-q', 'origin/main');
      git(host, 'push', '-q', '-f', 'origin', 'of/b-cd4a8a25abc2');
      phase = 'green';
      return '';
    }
    if (line.includes('pr merge')) { phase = 'merged'; return ''; }
    if (line.includes('mergeable,mergeStateStatus')) return { title: 'Do it', baseRefName: 'main', isCrossRepository: false, changedFiles: 1, state: phase === 'merged' ? 'MERGED' : 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: phase === 'behind' ? 'BEHIND' : 'BLOCKED', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, statusCheckRollup: [green] };
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [green] };
    if (line.includes('/compare/')) return { files: [], commits: [] }; // no file of main is shared with the pull request
    if (line.includes('--json baseRefName,headRefOid')) return { baseRefName: 'main', headRefOid: 'abc' };
    if (line.includes('--json files')) return { files: [{ path: 'b.txt' }] };
    if (line.includes('commits/main/check-runs')) return { check_runs: [] };
    if (line.startsWith('gh api repos/o/r') && !line.includes('/', 'gh api repos/o/r'.length)) return { allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: true };
    return null;
  });
  const wait = builtins({ github: g }, { requiredCheck: 'gate' }).waits['github.pr.merged'];
  const db = open(':memory:'); db.setPr('T-1#1', 9);
  db.upsertTicket({ id: 'T-1', source: 'test', intent: 'open' });
  const ctx = { db, run: 'T-1#1', ticket: { id: 'T-1', title: 'Do it' }, outputs: { pr: { pr: 'https://github.com/o/r/pull/9' }, merge: MERGE_LATER }, step: {} };
  assert.equal(await wait(ctx), false, 'behind: rebased, not merged');
  const updated = tip('refs/heads/of/b-cd4a8a25abc2');
  assert.equal(git(host, 'rev-list', '--merges', 'origin/main..of/b-cd4a8a25abc2').trim(), '', 'no merge commit');
  assert.equal(await wait(ctx), false, 'green: merged now');
  const merge = calls.find(c => c.includes('pr merge'));
  assert.ok(merge?.includes(`--rebase --match-head-commit ${updated}`), merge);
  assert.equal(await wait(ctx), true);
});

// The run record of the fault of 2026-12-24: the step build/arm broke 4 times with "its head ... is not the commit the engine
// pushed". The branch was brought up to date by a rebase and then by a merge of main on top of it: neither check alone knew that head.
test('base-guard: a branch rebased onto main, then brought up to date by a merge of main, is the engine\'s and merges with no fault', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const moveMain = n => { git(other, 'pull', '-q', 'origin', 'main'); commit(other, `m${n}.txt`, `${n}\n`, `another merge ${n}`); git(other, 'push', '-q', 'origin', 'HEAD:main'); };
  moveMain(1);
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  git(host, 'rebase', '-q', 'origin/main');
  moveMain(2);
  git(host, 'fetch', '-q', 'origin');
  git(host, 'merge', '-q', '--no-edit', 'origin/main');
  git(host, 'push', '-q', '-f', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => {
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
    if (line.includes('/compare/')) return { files: [], commits: [] }; // no file of main is shared with the pull request
    if (line.includes('--json baseRefName,headRefOid')) return { baseRefName: 'main', headRefOid: 'abc' };
    if (line.includes('--json files')) return { files: [{ path: 'b.txt' }] };
    if (line.includes('commits/main/check-runs')) return { check_runs: [] };
    return null;
  });
  await g.merge(9, { method: 'squash' });
  assert.ok(calls.find(c => c.includes('pr merge'))?.includes(`--match-head-commit ${head}`));
});

// A timed job pushes notes straight to the base. `directPaths` names where; the guard stays for every other path and for the step's own push.
const direct = (cwd, files) => {
  const g = github({ repo: 'o/r', cwd, base: 'main', directPaths: ['notes'], run: async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: files.map(filename => ({ filename })) });
    if (line.includes('/pulls')) return '[]';
    return '';
  } });
  return g;
};
test('base-guard: a commit only under a directPaths path is no fault; another path or the step\'s own commit is', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  assert.deepEqual(await direct(cwd, ['notes/a.md', 'notes/b/c.md']).strayOnBase('a', 'b'), []);
  assert.deepEqual(await direct(cwd, ['notes/a.md', 'src/x.mjs']).strayOnBase('a', 'b'), ['j1']);
  assert.deepEqual(await direct(cwd, ['notes-x/a.md']).strayOnBase('a', 'b'), ['j1']);
  assert.deepEqual(await direct(cwd, ['notes/a.md']).strayOnBase('a', 'b', { own: ['j1'] }), ['j1']);
});

test('base-guard: with no directPaths the same commit is a fault that names the setting; with it the step goes on', async () => {
  for (const [paths, state] of [[['notes'], 'done'], [undefined, 'failed']]) {
    let tip = 'aaa';
    const g = github({ repo: 'o/r', base: 'main', directPaths: paths, run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      if (cmd === 'git') return `${tip}\trefs/heads/main\n`;
      if (line.includes('api rate_limit')) return JSON.stringify(plenty);
      if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
      if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: 'notes/a.md' }] });
      return '[]';
    } });
    const db = open(':memory:');
    db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
    const agent = { run: async () => { tip = 'bbb'; return { status: 'done' }; } };
    const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };
    const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
    assert.equal(res.state, state);
    if (state === 'failed') assert.match(res.error, /directPaths/);
  }
});

// The run record of AST-3623 (build/make): the base moved while the step ran, by a pull request merged by rebase. GitHub linked the
// commit to its pull request a few seconds after the merge, so the first read found none and the run failed with base-moved.
test('base-guard: a commit whose merged pull request is linked a moment late is no stray push, and the run ends with no fault', async () => {
  let tip = 'aaa', reads = 0;
  const g = github({ repo: 'o/r', base: 'main', settleMs: 1, run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (cmd === 'git') return `${tip}\trefs/heads/main\n`;
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'm1', commit: { message: 'Another change' } }] });
    if (line.includes('/commits/m1/pulls')) return JSON.stringify(++reads > 1 ? [{ number: 7, merged_at: '2026-12-24T10:00:00Z' }] : []);
    return '[]';
  } });
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = { run: async () => { tip = 'bbb'; return { status: 'done' }; } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
  assert.equal(res.state, 'done');
  assert.equal(db.entries('T-1', 'question').length, 0, 'no question to the owner');
  assert.deepEqual(await github({ repo: 'o/r', base: 'main', settleMs: 1, run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'm2' }] });
    return '[]';
  } }).strayOnBase('a', 'b'), ['m2'], 'a commit still held by no pull request after the wait stays stray');
});

// A rebase merge of a pull request with two commits: the first new commit is not its merge commit and is not linked yet.
test('base-guard: the earlier commits of a rebase-merged pull request are no fault; an unrelated commit with them still is', async () => {
  const { g } = adapter(mkdtempSync(join(tmpdir(), 'of-base-guard-')), line => {
    if (line.includes('/compare/')) return { status: 'ahead', commits: [
      { sha: 'r1', commit: { message: 'Step one of the change' } },
      { sha: 'r2', commit: { message: 'Step two of the change' } },
      { sha: 'x1', commit: { message: 'straight to main' } }] };
    if (/\/commits\/\w+\/pulls/.test(line)) return []; // not linked yet
    if (line.includes('/pulls?state=closed')) return [{ number: 9, merged_at: '2026-12-24T01:00:00Z', merge_commit_sha: 'r2' }];
    if (line.includes('/pulls/9/commits')) return [{ commit: { message: 'Step one of the change' } }, { commit: { message: 'Step two of the change\n\nbody' } }];
    return null;
  });
  assert.deepEqual(await g.strayOnBase('aaa', 'x1'), ['x1']);
});

// Replay of a stopped run: the pull request head was the engine's push plus the "of: pictures" commit of a step on another machine.
test('base-guard: a head that is the engine\'s push plus a pictures commit is put back and the merge waits, with no fault', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const pushed = tip('refs/heads/of/b-cd4a8a25abc2');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  commit(host, 'shot.png', 'x\n', 'of: pictures');
  git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  assert.notEqual(head, pushed);
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 2, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'transient' && e.notGreen === true && !e.faultCause);
  assert.equal(tip('refs/heads/of/b-cd4a8a25abc2'), pushed, 'the branch is back on the engine\'s push');
  assert.equal(calls.some(c => c.includes('pr merge')), false);
});

// The branch was brought up to date by a merge of main, and the pictures commit of a step on another machine came after it.
test('base-guard: a head that is a clean update of the engine\'s push plus a pictures commit is put back on the update, with no fault', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/T-1');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/T-1');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/T-1', 'origin/of/T-1');
  git(host, 'merge', '-q', '--no-edit', 'origin/main');
  git(host, 'push', '-q', 'origin', 'of/T-1');
  const updated = tip('refs/heads/of/T-1');
  commit(host, 'shot.png', 'x\n', 'of: pictures');
  git(host, 'push', '-q', 'origin', 'of/T-1');
  const head = tip('refs/heads/of/T-1');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/T-1', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 2, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'transient' && e.notGreen === true && !e.faultCause);
  assert.equal(tip('refs/heads/of/T-1'), updated, 'the branch is back on the update');
  assert.equal(calls.some(c => c.includes('pr merge')), false);
});

// Replay of OSS-4999 step build/merged: the head was the engine's push plus a saver's "of: unfinished" commit and then a pictures commit.
test('base-guard: a head that is the engine\'s push plus a saver commit and a pictures commit is put back and the merge waits', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const pushed = tip('refs/heads/of/b-cd4a8a25abc2');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-cd4a8a25abc2', 'origin/of/b-cd4a8a25abc2');
  commit(host, 'late.txt', 'y\n', 'of: unfinished');
  commit(host, 'shot.png', 'x\n', 'of: pictures');
  git(host, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 3, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'transient' && e.notGreen === true && !e.faultCause);
  assert.equal(tip('refs/heads/of/b-cd4a8a25abc2'), pushed);
  assert.equal(calls.some(c => c.includes('pr merge')), false);
});

// Replay of OSS-5112 step build/arm: the pictures commit of a step on another machine came first, and GitHub's update of the branch after it.
test('base-guard: a head that is a clean update on top of the engine\'s push plus a pictures commit is put back and the merge waits', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/T-2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/T-2');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/T-2', 'origin/of/T-2');
  commit(host, 'shot.png', 'x\n', 'of: pictures');
  git(host, 'push', '-q', 'origin', 'of/T-2');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'merge', '-q', '--no-edit', 'origin/main');
  git(host, 'push', '-q', 'origin', 'of/T-2');
  const head = tip('refs/heads/of/T-2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/T-2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 2, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'transient' && e.notGreen === true && !e.faultCause);
  assert.equal(calls.some(c => c.includes('pr merge')), false);
});

// A force push that dropped the engine's commit: the branch no longer holds what the engine built.
test('base-guard: a branch that no longer holds the engine\'s push is refused', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  git(host, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  commit(host, 'other.txt', 'x\n', 'other work');
  git(host, 'push', '-q', '--force', 'origin', 'of/b-cd4a8a25abc2');
  const head = tip('refs/heads/of/b-cd4a8a25abc2');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'refused' && e.faultCause === 'head-moved' && /not the commit the engine pushed/.test(e.message));
  assert.equal(calls.some(c => c.includes('pr merge')), false, 'no merge was asked for');
});

// Replay of OSS-5860 step build/merged: a step on another machine pushed commits made as the engine's own identity on top of the
// engine's push (GitHub names no login for them), after GitHub's update of the branch. A commit by anyone else on top is taken the same way.
for (const email of ['noreply@outcome-factory.invalid', 'someone@example.invalid']) test(`base-guard: a commit by ${email} on the branch is no moved head`, async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), other = clone('other'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-ac3bcc02a596');
  commit(engine, 'b.txt', '2\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-ac3bcc02a596');
  commit(other, 'c.txt', '3\n', 'another merge');
  git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-ac3bcc02a596', 'origin/of/b-ac3bcc02a596');
  git(host, 'merge', '-q', '--no-edit', 'origin/main'); // the update of the branch
  writeFileSync(join(host, 'doc.txt'), 'a line\n');
  git(host, 'add', 'doc.txt');
  git(host, '-c', 'user.name=Outcome Factory', '-c', `user.email=${email}`, 'commit', '-q', '-m', 'the step\'s work');
  git(host, 'push', '-q', 'origin', 'of/b-ac3bcc02a596');
  const head = tip('refs/heads/of/b-ac3bcc02a596');
  const { g } = adapter(engine, line => {
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-ac3bcc02a596', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 1, statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'IN_PROGRESS' }] };
    return null;
  });
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.faultCause !== 'head-moved' && /checks/.test(e.message));
});

// The run record of the fault of 2026-12-25 (OSS-5167 build/make): a timed job's commit under a directPaths path moved the base while
// the step ran. The step's worktree had rebased onto the moved base, so that commit sat above the step's start and counted as its own.
test('base-guard: a directPaths commit that the step\'s worktree only rebased onto is not the step\'s own', async () => {
  const engine = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  git(engine, 'init', '-q', '-b', 'main');
  const commit = (cwd, f, text, msg) => { writeFileSync(join(cwd, f), text); git(cwd, 'add', f); git(cwd, 'commit', '-q', '-m', msg); };
  commit(engine, 'a.txt', '1\n', 'first');
  const start = git(engine, 'rev-parse', 'HEAD').trim();
  // Another writer's clone makes the note; the step's worktree only fetches it.
  const other = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  execFileSync('git', ['clone', '-q', engine, other], { stdio: 'pipe' });
  commit(other, 'notes.txt', 'n\n', 'a note');
  const noteSha = git(other, 'rev-parse', 'HEAD').trim();
  git(engine, 'fetch', '-q', other, 'main:moved');
  git(engine, 'checkout', '-q', '-b', 'work', 'main');
  commit(engine, 'w.txt', 'w\n', 'step work');
  git(engine, 'rebase', '-q', 'moved');
  const mine = git(engine, 'rev-parse', 'HEAD').trim();
  const g = github({ repo: 'o/r', cwd: engine, base: 'main', directPaths: ['notes.txt'], run: async (cmd, args, o) => execFileSync(cmd, [...ID, ...args], { ...o, encoding: 'utf8' }) });
  const own = await g.ownCommits(engine, start);
  assert.ok(own.includes(mine), 'the step\'s own rewritten commit is its own');
  assert.ok(!own.includes(noteSha), 'the other job\'s commit is not');
});

// Replay of the base-moved fault of a build/make step: a timed job's inbox commit moved the base, and the step's worktree
// fast-forwarded onto it (git records "merge <ref>: Fast-forward"). That commit was never made by the step, so it is no own commit.
test('base-guard: a directPaths commit that the step\'s worktree fast-forwarded onto is not the step\'s own', async () => {
  const engine = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  git(engine, 'init', '-q', '-b', 'main');
  const commit = (cwd, f, text, msg) => { writeFileSync(join(cwd, f), text); git(cwd, 'add', f); git(cwd, 'commit', '-q', '-m', msg); };
  commit(engine, 'a.txt', '1\n', 'first');
  const start = git(engine, 'rev-parse', 'HEAD').trim();
  const other = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  execFileSync('git', ['clone', '-q', engine, other], { stdio: 'pipe' });
  commit(other, 'notes.txt', 'n\n', 'a note');
  const noteSha = git(other, 'rev-parse', 'HEAD').trim();
  git(engine, 'fetch', '-q', other, 'main:moved');
  git(engine, 'checkout', '-q', '-b', 'work', 'main');
  git(engine, 'merge', '-q', '--ff-only', 'moved');
  const g = github({ repo: 'o/r', cwd: engine, base: 'main', directPaths: ['notes.txt'], run: async (cmd, args, o) => execFileSync(cmd, [...ID, ...args], { ...o, encoding: 'utf8' }) });
  const own = await g.ownCommits(engine, start);
  assert.ok(!own.includes(noteSha), 'the other job\'s commit is not the step\'s own');
});

// Replay of OSS-5821 step build/merged: the pictures commit changed a picture the branch already held, so it was no foreign head.
test('base-guard: a head that is the engine\'s push plus a pictures commit that replaces a picture is put back and the merge waits', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-432758897f4b');
  commit(engine, 'shot.png', '1\n', 'the work');
  git(engine, 'push', '-q', 'origin', 'of/b-432758897f4b');
  const pushed = tip('refs/heads/of/b-432758897f4b');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-432758897f4b', 'origin/of/b-432758897f4b');
  commit(host, 'shot.png', '2\n', 'of: pictures');
  git(host, 'push', '-q', 'origin', 'of/b-432758897f4b');
  const head = tip('refs/heads/of/b-432758897f4b');
  const { g, calls } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-432758897f4b', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 2, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.kind === 'transient' && e.notGreen === true && !e.faultCause);
  assert.equal(tip('refs/heads/of/b-432758897f4b'), pushed);
  assert.equal(calls.some(c => c.includes('pr merge')), false);
});

test('a pull request that changes no files is refused with its own cause code, never unknown', async () => {
  const engine = mkdtempSync(join(tmpdir(), 'of-empty-pr-'));
  const { g } = adapter(engine, line => (line.includes('title,state')
    ? { title: 'Do it', state: 'OPEN', headRefName: 'of/b-cd4a8a25abc2', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, changedFiles: 0, statusCheckRollup: [] } : null));
  await assert.rejects(g.merge(1328, { method: 'squash' }), e => e.kind === 'refused' && e.faultCause === 'pr-empty' && /pull request 1328 not merged: it changes no files/.test(e.message));
});

// Replay of AST-4439 step build/merged: the engine took a saver's "of: unfinished" commit out of the branch, which wrote the commits
// after it again on new ids. The head is the engine's work with no saver, not a commit that holds the engine's old tip.
test('base-guard: a branch with the saver\'s commit taken out is no moved head', async () => {
  const { clone, commit, tip } = repos();
  const engine = clone('engine'), host = clone('host');
  git(engine, 'checkout', '-q', '-b', 'of/b-d7ed5f2abae9');
  commit(engine, 'b.txt', '2\n', 'the work');
  commit(engine, 'saved.txt', 'half\n', 'of: unfinished');
  commit(engine, 'c.txt', '3\n', 'more work');
  git(engine, 'push', '-q', 'origin', 'of/b-d7ed5f2abae9');
  git(host, 'fetch', '-q', 'origin');
  git(host, 'checkout', '-q', '-B', 'of/b-d7ed5f2abae9', 'origin/of/b-d7ed5f2abae9~2'); // the commit before the saver keeps its id
  git(host, 'cherry-pick', 'origin/of/b-d7ed5f2abae9'); // the one after it is written again
  git(host, 'push', '-q', '--force', 'origin', 'of/b-d7ed5f2abae9');
  const head = tip('refs/heads/of/b-d7ed5f2abae9');
  const { g } = adapter(engine, line => {
    if (line.includes('title,state')) return { title: 'Do it', state: 'OPEN', headRefName: 'of/b-d7ed5f2abae9', headRefOid: head, baseRefName: 'main', isCrossRepository: false, changedFiles: 2, statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'IN_PROGRESS' }] };
    return null;
  });
  await assert.rejects(g.merge(9, { method: 'squash' }), e => e.faultCause !== 'head-moved' && /checks/.test(e.message));
});
