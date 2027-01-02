// The base branch is guarded. An agent step whose session pushes to the base itself (a hook skipped with --no-verify)
// stops the run with a fault; a base moved by merged pull requests is no fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { runJob } from '../src/runner.mjs';
import { open } from '../src/db.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const ID = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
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
  return { clone, commit };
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

// A timed job pushes notes straight to the base. `directPaths` names where; the guard stays for every other path and for the step's own push.
const direct = (cwd, files, answer) => {
  const g = github({ repo: 'o/r', cwd, base: 'main', directPaths: ['notes'], run: async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) { if (answer) return answer(); return JSON.stringify({ files: files.map(filename => ({ filename })) }); }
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

test('base-guard: a commit whose files GitHub does not answer is no stray push, a read that answers still decides', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  const refused = () => JSON.stringify({ message: 'API rate limit exceeded' });
  const thrown = () => { throw new Error('gh exited 1'); };
  assert.deepEqual(await direct(cwd, [], refused).strayOnBase('a', 'b'), []);
  assert.deepEqual(await direct(cwd, [], thrown).strayOnBase('a', 'b'), []);
  assert.deepEqual(await direct(cwd, ['src/x.mjs']).strayOnBase('a', 'b'), ['j1']);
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
  const wt = join(mkdtempSync(join(tmpdir(), 'of-base-guard-')), 'run');
  git(engine, 'worktree', 'add', '-q', '-b', 'work', wt, 'main');
  commit(wt, 'w.txt', 'w\n', 'step work');
  git(wt, 'rebase', '-q', 'moved');
  const mine = git(wt, 'rev-parse', 'HEAD').trim();
  const g = github({ repo: 'o/r', cwd: engine, base: 'main', directPaths: ['notes.txt'], run: async (cmd, args, o) => execFileSync(cmd, [...ID, ...args], { ...o, encoding: 'utf8' }) });
  const own = await g.ownCommits(wt, start);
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
  const wt = join(mkdtempSync(join(tmpdir(), 'of-base-guard-')), 'run');
  git(engine, 'worktree', 'add', '-q', '-b', 'work', wt, 'main');
  git(wt, 'merge', '-q', '--ff-only', 'moved');
  const g = github({ repo: 'o/r', cwd: engine, base: 'main', directPaths: ['notes.txt'], run: async (cmd, args, o) => execFileSync(cmd, [...ID, ...args], { ...o, encoding: 'utf8' }) });
  const own = await g.ownCommits(wt, start);
  assert.ok(!own.includes(noteSha), 'the other job\'s commit is not the step\'s own');
});

// Replay of the base-moved fault of a build/make step: the step's folder was the repository's own checkout, where a timed job
// commits its inbox notes. That commit sits in the checkout's reflog as a commit, so it counted as the step's own and as a stray push.
test('base-guard: a timed job\'s inbox commit in the shared checkout is not the step\'s own, and the run ends with no fault', async () => {
  const engine = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  git(engine, 'init', '-q', '-b', 'main');
  writeFileSync(join(engine, 'a.txt'), '1\n'); git(engine, 'add', 'a.txt'); git(engine, 'commit', '-q', '-m', 'first');
  const start = git(engine, 'rev-parse', 'HEAD').trim();
  const dropbox = join(engine, 'projects/demo/inbox');
  execFileSync('mkdir', ['-p', dropbox]);
  writeFileSync(join(dropbox, 'n.md'), 'n\n'); git(engine, 'add', '.'); git(engine, 'commit', '-q', '-m', 'inbox note');
  const note = git(engine, 'rev-parse', 'HEAD').trim();
  let tip = start;
  const g = github({ repo: 'o/r', cwd: engine, base: 'main', directPaths: ['projects/demo/inbox'], run: async (cmd, args, o) => {
    const line = [cmd, ...args].join(' ');
    if (cmd === 'git' && args[0] === 'ls-remote') return `${tip}\trefs/heads/main\n`;
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: note }] });
    if (line.includes(`/commits/${note}`) && !line.includes('/pulls')) return JSON.stringify({ files: [{ filename: 'projects/demo/inbox/n.md' }] });
    return '[]';
  } });
  assert.deepEqual(await g.ownCommits(engine, start), []);
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = { dir: () => engine, run: async () => { tip = note; return { status: 'done' }; } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
  assert.equal(res.state, 'done');
  assert.equal(db.entries('T-1', 'question').length, 0, 'no question to the owner');
});

// Replay of the base-moved fault of a build/make step (the run record of the board's inbox job): a timed job's commit changed no file
// (a merge that added nothing). It holds nothing outside a directPaths path, so it is no stray push, and the run ends with no fault
// and no question to the owner. A commit that holds a file outside the paths is still stray.
test('base-guard: a timed job\'s commit with no changed file is no stray push, and the build/make run ends with no fault', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  assert.deepEqual(await direct(cwd, []).strayOnBase('a', 'b'), []);
  assert.deepEqual(await direct(cwd, []).strayOnBase('a', 'b', { own: ['j1'] }), ['j1']);
  assert.deepEqual(await direct(cwd, ['src/x.mjs']).strayOnBase('a', 'b'), ['j1']);
  let tip = 'aaa';
  const g = github({ repo: 'o/r', base: 'main', directPaths: ['notes'], run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (cmd === 'git') return `${tip}\trefs/heads/main\n`;
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [] });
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
});

test('base-guard: a timed job\'s merge of a moved base is judged by its parents, not by the files of the other side', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  const mk = (commits, files) => github({ repo: 'o/r', cwd, base: 'main', directPaths: ['notes'], run: async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/unknown...')) return JSON.stringify({ status: 'diverged', commits: [] });
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits });
    if (/\/commits\/m1$/.test(line)) return JSON.stringify({ files: files.map(filename => ({ filename })) });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: 'notes/a.md' }] });
    return line.includes('/pulls') ? '[]' : '';
  } });
  const parents = [{ sha: 'j1' }, { sha: 'pr1' }];
  const range = [{ sha: 'pr1' }, { sha: 'j1' }, { sha: 'm1', parents }];
  // m1 merges another commit of the move into the job's commit and shows that commit's files.
  const g = mk(range, ['src/other.mjs']);
  assert.ok(!(await g.strayOnBase('a', 'm1')).includes('m1'), 'the merge is no stray push');
  const alien = mk([{ sha: 'j1' }, { sha: 'm1', parents: [{ sha: 'j1' }, { sha: 'unknown' }] }], ['src/other.mjs']);
  assert.ok((await alien.strayOnBase('a', 'm1')).includes('m1'), 'a merge of a commit outside the move stays stray');
});

// Replay of the base-moved fault of a timed job's merge: the job's commit was made on an older base, and its merge took in the
// base head at the time, so one parent is a commit the base held before the move began (an ancestor of its start), in no range.
test('base-guard: a timed job\'s merge with a parent the base already held is no stray push', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'of-base-guard-'));
  const mk = (relation) => github({ repo: 'o/r', cwd, base: 'main', directPaths: ['notes'], run: async (cmd, args, o) => {
    if (cmd === 'git') return execFileSync('git', [...ID, ...args], { ...o, encoding: 'utf8' });
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/old1...a')) return JSON.stringify({ status: relation, commits: [] });
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }, { sha: 'm1', parents: [{ sha: 'j1' }, { sha: 'old1' }] }] });
    if (/\/commits\/m1$/.test(line)) return JSON.stringify({ files: [{ filename: 'src/other.mjs' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: 'notes/a.md' }] });
    return line.includes('/pulls') ? '[]' : '';
  } });
  assert.ok(!(await mk('ahead').strayOnBase('a', 'm1')).includes('m1'), 'the merge is no stray push');
  assert.ok((await mk('diverged').strayOnBase('a', 'm1')).includes('m1'), 'a parent outside the base history stays stray');
});

// The run record of a build (make step): GitHub was short of calls, so the compare read answered no status; the whole move was
// named stray and two builds stopped, though the one commit lay only under directPaths. A read that shows nothing checks nothing.
test('base-guard: a compare read that answers no status is no stray push and no question to the owner', async () => {
  for (const answer of [() => JSON.stringify({ message: 'API rate limit exceeded' }), () => '']) {
    let tip = 'aaa';
    const g = github({ repo: 'o/r', base: 'main', directPaths: ['notes'], run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      if (cmd === 'git') return `${tip}\trefs/heads/main\n`;
      if (line.includes('api rate_limit')) return JSON.stringify(plenty);
      if (line.includes('/compare/')) return answer();
      return '[]';
    } });
    assert.deepEqual(await g.strayOnBase('aaa', 'bbb'), []);
    const db = open(':memory:');
    db.upsertTicket({ id: 'T-1', source: 'test', title: 'Do it', job: 'build' });
    db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
    const agent = { run: async () => { tip = 'bbb'; return { status: 'done' }; } };
    const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
    const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), adapters: { agent, github: g } });
    assert.equal(res.state, 'done');
  }
});

// Replay of the base-moved fault of a build/make step: a timed job's commit lay only under the inbox of a project that the setting
// did not list. With one `*` entry the run ends with no fault and no question to the owner; a file outside the inbox is still stray.
test('base-guard: a star entry of directPaths covers the inbox of a project the setting does not list', async () => {
  const mk = file => github({ repo: 'o/r', base: 'main', directPaths: ['projects/*/inbox'], run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: file }] });
    return '[]';
  } });
  assert.deepEqual(await mk('projects/newproj/inbox/macbook/last.md').strayOnBase('a', 'b'), []);
  assert.deepEqual(await mk('projects/newproj/notes/last.md').strayOnBase('a', 'b'), ['j1']);
  assert.deepEqual(await mk('projects//inbox/last.md').strayOnBase('a', 'b'), ['j1']);
  let tip = 'aaa';
  const g = github({ repo: 'o/r', base: 'main', directPaths: ['projects/*/inbox'], run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (cmd === 'git') return `${tip}\trefs/heads/main\n`;
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: 'projects/newproj/inbox/macbook/last.md' }] });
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
});

// Replay of the base-moved fault of a build/make step: the setting listed the inbox of each known project, and a timed job's first
// commit for a project added later lay under its inbox. The run ends with no fault and no question to the owner.
test('base-guard: listed inboxes of several projects cover the inbox of a project added later', async () => {
  const listed = ['one', 'two', 'three'].map(n => `projects/${n}/inbox`);
  const mk = file => github({ repo: 'o/r', base: 'main', directPaths: listed, run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify(plenty);
    if (line.includes('/compare/')) return JSON.stringify({ status: 'ahead', commits: [{ sha: 'j1' }] });
    if (/\/commits\/j1$/.test(line)) return JSON.stringify({ files: [{ filename: file }] });
    return '[]';
  } });
  assert.deepEqual(await mk('projects/later/inbox/mac/last.md').strayOnBase('a', 'b'), []);
  assert.deepEqual(await mk('projects/later/notes/last.md').strayOnBase('a', 'b'), ['j1']);
  assert.deepEqual(await mk('other/later/inbox/last.md').strayOnBase('a', 'b'), ['j1']);
});
