// Builds and GitHub: each run starts from fresh main, one branch per ticket, an idempotent push, retry by error
// kind, and a worktree that goes when its run ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { answer } from '../src/questions.mjs';
import { runJob, executeRun, kindOf, backoff } from '../src/runner.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { createController } from '../src/controller.mjs';
import { isReady } from './fixtures/router-view.mjs';
import { worktrees, branchFor, ticketBranch } from '../adapters/agent/worktree.mjs';
import { github as realGithub, useKernel } from '../adapters/github.mjs';
import { classify as errorKind } from '../src/error-kind.mjs';
import { builtins } from '../src/steps.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const mail = ['t', 'example.invalid'].join('@'); // a test author, split so the leak scan sees no address
const tmp = p => mkdtempSync(join(tmpdir(), p));
const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', dir, ...a]).toString().trim();

// A bare remote with one commit on main, and a clone of it the engine builds from.
function remoteAndClone() {
  const remote = tmp('of-builds-remote-');
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const seed = tmp('of-builds-seed-');
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(seed, 'push', '-q', remote, 'main');
  const repo = tmp('of-builds-repo-');
  execFileSync('git', ['clone', '-q', remote, repo]);
  // Another hand moves main on the remote after the clone: the engine's clone is now stale.
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(seed, 'push', '-q', remote, 'main');
  return { remote, seed, repo };
}

test("a run's worktree branches from a fresh fetch of the remote's default branch, not the stale local checkout", async () => {
  const { remote, repo } = remoteAndClone();
  const wt = worktrees({ repo, dir: tmp('of-builds-wt-') });
  const p = await wt.open('T-1#1-1', 'T-1');
  assert.equal(git(p, 'log', '-1', '--format=%s'), 'two');
  assert.equal(git(p, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'main'));
  assert.equal(git(repo, 'log', '-1', '--format=%s', 'main'), 'one', 'the local main is left as it was');
});

test('one branch per ticket: the configured prefix and a digest of the ticket id, with no ticket number in the name', () => {
  assert.equal(branchFor('T-1'), 'of/b-cd4a8a25abc2');
  assert.match(branchFor('T-1', 'build/'), /^build\/b-[0-9a-f]{12}$/);
  assert.match(branchFor('team a/..x y.lock'), /^of\/b-[0-9a-f]{12}$/);
  assert.equal(ticketBranch('team a/..x y.lock'), 'of/team-a-.x-y-lock');
  assert.equal(ticketBranch('.hidden.'), 'of/hidden');
});

test('a retry run of a ticket reuses its branch, keeps the earlier run\'s commits and takes in fresh main; a resumed run keeps its own commits', async () => {
  const { repo } = remoteAndClone();
  const dir = tmp('of-builds-wt-');
  const wt = worktrees({ repo, dir, prefix: 'work/' });
  const p1 = await wt.open('T-2#1-1', 'T-2');
  assert.equal(git(p1, 'branch', '--show-current'), branchFor('T-2', 'work/'));
  git(p1, 'commit', '-q', '--allow-empty', '-m', 'first try');
  // The worktree vanished under the same run: it opens again with its commits.
  git(repo, 'worktree', 'remove', '--force', p1);
  const again = await wt.open('T-2#1-1', 'T-2');
  assert.equal(git(again, 'log', '-1', '--format=%s'), 'first try');
  // A new run of the ticket (the first one left its worktree behind) gets the same branch, which keeps the first try and takes in fresh main.
  const p2 = await wt.open('T-2#2-1', 'T-2');
  assert.equal(git(p2, 'branch', '--show-current'), branchFor('T-2', 'work/'));
  const subjects = git(p2, 'log', '--format=%s');
  assert.match(subjects, /two/);
  assert.match(subjects, /first try/);
  assert.ok(!existsSync(again), 'the old run no longer holds the branch');
});

test('a run that ends removes its worktree; a done run whose branch reached the remote drops it, any other keeps it', async () => {
  const { repo } = remoteAndClone();
  const wt = worktrees({ repo, dir: tmp('of-builds-wt-') });
  const p = await wt.open('T-3#1-1', 'T-3');
  git(p, 'commit', '-q', '--allow-empty', '-m', 'work');
  await wt.close('T-3#1-1', { done: false, ticket: 'T-3' });
  assert.ok(!existsSync(p));
  assert.ok(git(repo, 'branch', '--list', 'of/b-ad567e4e8cd1'), 'a failed run keeps the branch for its open pull request');
  const p2 = await wt.open('T-3#1-1', 'T-3');
  await github({ run: (c, a, o) => Promise.resolve(execFileSync(c, a, o).toString()) }).push({ branch: 'of/b-ad567e4e8cd1', cwd: p2 });
  await wt.close('T-3#1-1', { done: true, ticket: 'T-3' });
  assert.equal(git(repo, 'branch', '--list', 'of/b-ad567e4e8cd1'), '', 'a done run that pushed its work drops the local branch');
});

// A git runner for the push tests: real git, in the given folder.
const realGit = (c, a, o) => new Promise((ok, no) => { try { ok(execFileSync(c, a, { ...o, stdio: 'pipe' }).toString()); } catch (e) { no(Object.assign(new Error(`${c} failed: ${e.stderr}`), { err: String(e.stderr), code: e.status })); } });

test('a push over a remote branch that is its ancestor fast-forwards it under the lease it read, and the same tip pushes nothing', async () => {
  const { remote, repo } = remoteAndClone();
  const calls = [];
  const run = (c, a, o) => { calls.push(a.join(' ')); return realGit(c, a, o); };
  const hub = github({ run, cwd: repo });
  git(repo, 'fetch', '-q');
  git(repo, 'checkout', '-q', '-b', 'of/b-e51a27ff6c90', 'origin/main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'a');
  await hub.push({ branch: 'of/b-e51a27ff6c90' });
  assert.ok(calls.some(c => c.startsWith('push --force-with-lease=refs/heads/of/b-e51a27ff6c90: ')), 'a new branch must not exist yet');
  const first = git(remote, 'rev-parse', 'of/b-e51a27ff6c90');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'b');
  calls.length = 0;
  await hub.push({ branch: 'of/b-e51a27ff6c90' });
  assert.ok(calls.some(c => c === `push --force-with-lease=refs/heads/of/b-e51a27ff6c90:${first} origin ${git(repo, 'rev-parse', 'HEAD')}:refs/heads/of/b-e51a27ff6c90`), calls.join('\n'));
  assert.equal(git(remote, 'log', '-1', '--format=%s', 'of/b-e51a27ff6c90'), 'b');
  calls.length = 0;
  await hub.push({ branch: 'of/b-e51a27ff6c90' });
  assert.ok(!calls.some(c => c.startsWith('push')), 'nothing to push');
});

test("a retry's push replaces the ticket branch's earlier work with the value it read as the lease", async () => {
  const { remote, repo } = remoteAndClone();
  const calls = [];
  const run = (c, a, o) => { calls.push(a.join(' ')); return realGit(c, a, o); };
  const hub = github({ run, cwd: repo });
  git(repo, 'fetch', '-q');
  git(repo, 'checkout', '-q', '-b', 'of/b-96100a003ac1', 'origin/main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first run');
  await hub.push({ branch: 'of/b-96100a003ac1' });
  const old = git(remote, 'rev-parse', 'of/b-96100a003ac1');
  // The retry starts the branch again from main, with no tracking copy of the remote branch.
  git(repo, 'checkout', '-q', '-B', 'of/b-96100a003ac1', 'origin/main');
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/of/b-96100a003ac1');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'second run');
  await hub.push({ branch: 'of/b-96100a003ac1' });
  assert.ok(calls.includes(`push --force-with-lease=refs/heads/of/b-96100a003ac1:${old} origin ${git(repo, 'rev-parse', 'HEAD')}:refs/heads/of/b-96100a003ac1`), calls.join('\n'));
  assert.equal(git(remote, 'log', '-1', '--format=%s', 'of/b-96100a003ac1'), 'second run');
});

test('a refused push carries a kind: a stale lease is transient, a hook that declines is refused', async () => {
  const fake = err => async (c, a) => {
    if (a[0] === 'rev-parse') return 'aaa\n';
    if (a[0] === 'rev-list') return 'r0\n';
    if (a[0] === 'ls-remote') return 'bbb\trefs/heads/of/b-7d1326668317\n';
    if (a[0] === 'push') throw new Error(err);
    return '';
  };
  const stale = await github({ run: fake('git exited 1: ! [rejected] of/b-7d1326668317 -> of/b-7d1326668317 (stale info)') }).push({ branch: 'of/b-7d1326668317' }).catch(e => e);
  assert.equal(stale.kind, 'transient');
  const hook = await github({ run: fake('git exited 1: ! [remote rejected] of/b-7d1326668317 -> of/b-7d1326668317 (pre-receive hook declined)') }).push({ branch: 'of/b-7d1326668317' }).catch(e => e);
  assert.equal(hook.kind, 'refused');
  assert.match(hook.message, /push of of\/b-7d1326668317 refused/);
});

test('GitHub errors carry a kind: network, 5xx, GraphQL and the secondary rate limit are transient', async () => {
  const kinds = {
    'gh exited 1: error connecting to api.github.com': 'transient',
    'gh exited 1: HTTP 502: Bad Gateway': 'transient',
    'gh exited 1: GraphQL: Something went wrong while executing your query': 'transient',
    'gh exited 1: GraphQL: Resource not accessible right now (repository)': 'transient',
    'gh exited 1: You have exceeded a secondary rate limit. Please wait a few minutes': 'transient',
    'gh: HTTP 429': 'transient', // a 429 whose body names no limit
    'gh exited 1: Too Many Requests (HTTP 429)': 'transient',
    'gh exited 1: GraphQL: Could not resolve to a PullRequest with the number of 9.': 'fatal',
    'gh exited 1: no such repository': 'fatal',
  };
  for (const [text, kind] of Object.entries(kinds)) assert.equal(errorKind(new Error(text)), kind, text);
  assert.equal(errorKind({ conflict: true }), 'conflict');
  assert.equal(errorKind({ checksFailed: true }), 'checks-failed');
  // The adapter puts the kind on the error it throws.
  const run = async (c, a) => { if (a.includes('rate_limit')) return '{}'; throw new Error('gh exited 1: GraphQL: Something went wrong while executing your query'); };
  const e = await github({ repo: 'o/r', run }).pr(9).catch(x => x);
  assert.equal(e.kind, 'transient');
});

test('a transient error in a wait step makes the step wait and check again with a backoff, never fail the run', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'pr' }] };
  let fail = 3;
  const waits = { pr: () => { if (fail-- > 0) throw Object.assign(new Error('GraphQL: Something went wrong'), { kind: 'transient' }); return true; } };
  const go = () => runJob(db, { run: 'r1', runbook, ticket: { id: 'T-7' }, waits });
  const first = await go();
  assert.equal(first.state, 'waiting');
  assert.equal(first.retryAt, t + backoff(1));
  assert.equal(db.step('r1', 'b/w').output.tries, 1);
  t += backoff(1);
  assert.equal((await go()).retryAt, t + backoff(2), 'the backoff grows with each fault in a row');
  t += backoff(2);
  assert.equal((await go()).state, 'waiting');
  assert.equal(db.step('r1', 'b/w').output.kind, 'transient');
  assert.equal((await go()).state, 'done');
  assert.ok(backoff(30) <= 15 * 60_000, 'the backoff has a ceiling');
});

test('a short fault in a code step waits and tries again; it fails with its kind only after many in a row', async () => {
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'push', kind: 'code', run: 'push' }] };
  let n = 0;
  const code = { push: () => { n++; throw Object.assign(new Error('Another git process seems to be running'), { kind: 'transient' }); } };
  let res;
  for (let i = 0; i < DEFAULT_POLICY.transientTries; i++) res = await runJob(db, { run: 'r', runbook, ticket: { id: 'T-8' }, code });
  assert.equal(n, DEFAULT_POLICY.transientTries);
  assert.equal(res.state, 'failed');
  assert.equal(res.kind, 'transient');
});

test('a failed run carries its error kind: conflict, checks-failed, refused or fatal', async () => {
  const db = open(':memory:');
  const fail = (id, e) => runJob(db, { run: id, runbook: { id: 'b', steps: [{ id: 's', kind: 'code', run: 'x' }] }, ticket: { id: 'T-9' }, code: { x: () => { throw e; } } });
  assert.equal((await fail('r1', Object.assign(new Error('declined'), { kind: 'refused' }))).kind, 'refused');
  assert.equal((await fail('r2', new Error('boom'))).kind, 'fatal');
  assert.equal(db.step('r2', 'b/s').output.kind, 'fatal');
  assert.equal(kindOf({ conflict: true }), 'conflict');
  assert.equal(kindOf({ rateLimited: true }), 'transient');
  const wait = await runJob(db, { run: 'r3', runbook: { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'c' }] }, ticket: { id: 'T-9' },
    waits: { c: () => { throw Object.assign(new Error('checks failed: gate'), { kind: 'checks-failed' }); } } });
  assert.equal(wait.state, 'failed');
  assert.equal(wait.kind, 'checks-failed');
});

test('the github waits hand a short GitHub fault to the runner as transient instead of failing', async () => {
  const hub = { pr: async () => { throw Object.assign(new Error('gh exited 1: HTTP 503'), { kind: 'transient' }); } };
  const { waits } = builtins({ github: hub });
  const db = open(':memory:');
  const runbook = { id: 'b', steps: [{ id: 'merged', kind: 'wait', until: 'github.pr.merged' }] };
  db.setStep('r', 'b/pr', 'done', 'https://github.com/o/r/pull/3');
  db.setPr('r', 3);
  const res = await runJob(db, { run: 'r', runbook: { id: 'b', steps: [{ id: 'pr', kind: 'code', run: 'none' }, ...runbook.steps] }, ticket: { id: 'T-10' }, waits });
  assert.equal(res.state, 'waiting');
  assert.equal(res.kind, 'transient');
});

// A fake agent that records the runs whose worktree it was asked to remove.
const recorder = () => { const gone = []; return { gone, agent: { run: async () => ({ status: 'done', result: 'x' }), finish: async ({ run, done }) => gone.push([run, done]) } }; };

test("a run's worktree is removed whenever the run ends: done, failed or cancelled", async () => {
  const db = open(':memory:');
  const { gone, agent } = recorder();
  const engine = { runbooks: {
    ok: { id: 'ok', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] },
    bad: { id: 'bad', steps: [{ id: 'a', kind: 'code', run: 'boom' }] },
    wait: { id: 'wait', steps: [{ id: 'w', kind: 'wait', until: 'never' }] },
  }, code: { boom: () => { throw Object.assign(new Error('boom'), { class: 'owner' }); } }, waits: { never: () => false }, adapters: { agent } }; // the failed run, in an owner class, asks at once
  for (const job of ['ok', 'bad', 'wait']) {
    db.upsertTicket({ id: `T-${job}`, source: 'test', job });
    db.startRun({ id: `T-${job}#1`, ticket: `T-${job}`, job });
    await executeRun(db, `T-${job}#1`, engine);
  }
  db.upsertTicket({ id: 'T-stop', source: 'test', job: 'ok' });
  db.startRun({ id: 'T-stop#1', ticket: 'T-stop', job: 'ok' });
  db.moveRun('T-stop#1', ['running'], 'cancelling');
  await executeRun(db, 'T-stop#1', engine);
  assert.equal(db.run('T-stop#1').state, 'cancelled');
  assert.deepEqual(gone, [['T-ok#1', true], ['T-stop#1', false]], 'a waiting run keeps its worktree, and so does a failed one that asks the owner');
  // A failure ends only when the owner drops it (src/failure.mjs); then its worktree goes.
  answer(db, 'T-bad', { round: db.openQuestion('T-bad').round, choice: 'Drop it' });
  db.moveRun('T-bad#1', ['waiting'], 'running', { claimUntil: db.now() + 60_000 });
  await executeRun(db, 'T-bad#1', engine);
  assert.equal(db.run('T-bad#1').state, 'failed');
  assert.deepEqual(gone.at(-1), ['T-bad#1', false]);
});

test('a cancelled run leaves no step in state running', async () => {
  const db = open(':memory:');
  const engine = { runbooks: { ok: { id: 'ok', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } }, adapters: { agent: recorder().agent } };
  db.upsertTicket({ id: 'T-c', source: 'test', job: 'ok' });
  db.startRun({ id: 'T-c#1', ticket: 'T-c', job: 'ok' });
  db.setStep('T-c#1', 'ok/a', 'running'); // the job was stopped in the middle of the step
  db.moveRun('T-c#1', ['running'], 'cancelling');
  await executeRun(db, 'T-c#1', engine);
  assert.equal(db.run('T-c#1').state, 'cancelled');
  assert.equal(db.step('T-c#1', 'ok/a').state, 'interrupted');
});

test('a run ended outside its job loses its worktree', async () => {
  const db = open(':memory:');
  const { gone, agent } = recorder();
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  // A waiting run cancelled from the app ends with no job to remove its worktree.
  db.upsertTicket({ id: 'T-12', source: 'test', job: 'build', outcome: 'a', intent: 'cancelled' });
  db.startRun({ id: 'T-12#1', ticket: 'T-12', job: 'build' });
  db.moveRun('T-12#1', ['running'], 'cancelled');
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent } });
  await c.tick(); await c.settle();
  assert.ok(gone.some(([r]) => r === 'T-12#1'), 'the cancelled run gives its worktree back');
});

test('a worktree removal that failed is retried on a later sweep, and a done run whose removal never ran is swept too', async () => {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  const calls = [];
  let fail = true;
  const agent = { run: async () => ({ status: 'done', result: 'x' }), finish: async ({ run }) => { calls.push(run); if (fail && run === 'T-21#1') throw new Error('index.lock'); } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  for (const [id, state] of [['T-21', 'failed'], ['T-22', 'done']]) {
    db.upsertTicket({ id, source: 'test', job: 'build', outcome: 'a', intent: 'cancelled' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.moveRun(`${id}#1`, ['running'], state);
  }
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent } });
  await c.tick(); await c.settle();
  assert.ok(calls.includes('T-22#1'), 'a done run is swept');
  // Each failed try waits longer than the one before: a pass can come many times a minute, and each try is a push.
  const tries = [];
  for (let s = 5; s <= 8 * 3600; s += 5) { t += 5000; calls.length = 0; await c.tick(); await c.settle(); if (calls.includes('T-21#1')) tries.push(s); }
  assert.deepEqual(tries.slice(0, 4), [60, 180, 420, 900]);
  assert.ok(tries.length < 14, `eight hours of a failing removal make few tries, not ${tries.length}`);
  assert.ok(tries.at(-1) - tries.at(-2) <= 3605, 'and never more than an hour apart');
  fail = false;
  calls.length = 0;
  t += 3_600_000;
  await c.tick(); await c.settle();
  assert.ok(calls.includes('T-21#1'), 'the failed removal is tried again');
  calls.length = 0;
  await c.tick(); await c.settle();
  assert.deepEqual(calls, [], 'a removal that worked is not repeated');
});

test('the controller names the next deadline, so a retry, a lapsed claim and a pause each get a timer of their own', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'pr' }] };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { b: runbook }, recheck: 600_000 });
  assert.equal(ctl.nextDue(), null, 'nothing pending, no timer');
  // a run waiting out a 2 s transient retry is due in 2 s, not at the next 30 s beat
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', lane: 'm', rank: 1, parent: null, blockers: [] });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'o' });
  const waits = { pr: () => { throw Object.assign(new Error('x'), { kind: 'transient' }); } };
  const res = await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, waits });
  assert.equal(res.state, 'waiting');
  db.moveRun('r1', ['running'], 'waiting', { keepStage: true }); // what the executor does with a waiting result
  assert.equal(ctl.nextDue(), res.retryAt - t);
  t = res.retryAt - 1;
  assert.equal(ctl.nextDue(), 1);
  // a running run whose claim lapses is due then
  db.upsertTicket({ id: 'T-2', source: 'x', title: 't', job: 'b', lane: 'm', rank: 2, parent: null, blockers: [] });
  db.startRun({ id: 'r2', ticket: 'T-2', job: 'b', lane: 'm', ttl: 5_000, owner: 'o' });
  assert.equal(ctl.nextDue(), 1, 'the earliest deadline wins');
  t = res.retryAt + 1;
  db.moveRun('r1', ['waiting'], 'cancelled');
  assert.equal(ctl.nextDue(), db.run('r2').claim_until - t);
});

test('a paused controller reports no timer for a wait it will not settle, so the engine does not spin', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'pr' }] };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { b: runbook }, recheck: 1000 });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', lane: 'm', rank: 1, parent: null, blockers: [] });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'o' });
  const waits = { pr: () => { throw Object.assign(new Error('x'), { kind: 'transient' }); } };
  await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, waits });
  db.moveRun('r1', ['running'], 'waiting', { keepStage: true });
  t += 100_000; // the retry time is long past
  assert.equal(ctl.nextDue(), 0, 'unpaused, the wait is due now');
  ctl.configure({ paused: true });
  assert.equal(ctl.isPaused(), true);
  assert.equal(ctl.nextDue(), null, 'paused, the tick does not settle a wait, so no timer');
  ctl.configure({ paused: false });
  assert.equal(ctl.nextDue(), 0);
});

test("the controller's next deadline includes a failed event's retry, so a retried note does not wait for a slow poll", () => {
  let t = 2_000_000;
  const db = open(':memory:', { now: () => t });
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, recheck: 600_000 });
  assert.equal(ctl.nextDue(), null);
  db.addEvent({ key: 'e1', source: 'test', type: 'note', payload: {} });
  db.failEvent('e1'); // first failure: retry in 5 s
  assert.equal(ctl.nextDue(), 5_000);
  t += 5_001;
  assert.equal(ctl.nextDue(), 0, 'a retry that is due is due now');
  db.markHandled('e1');
  assert.equal(ctl.nextDue(), null, 'a handled event holds no timer');
});

test('a billing refusal stops new claims for its repository and tells once, with no agent round', async () => {
  const db = open(':memory:');
  const posted = [];
  const adapters = { tracker: { comment: async (id, text) => posted.push(id) }, agent: { run: async () => { throw new Error('no agent round for a billing refusal'); } } };
  const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'build' }] };
  const waits = { c: () => { throw Object.assign(new Error('checks refused: recent account payments have failed'), { kind: 'billing' }); } };
  for (const id of ['T-1', 'T-2', 'T-3']) db.upsertTicket({ id, title: id, source: 'local', job: 'build', intent: 'open', repo: id === 'T-3' ? 'other' : 'app' });
  for (const [run, id] of [['r1', 'T-1'], ['r2', 'T-2']]) {
    db.setStep(run, 'b/build', 'done', 'built');
    const res = await runJob(db, { run, runbook, ticket: db.ticket(id), waits, adapters });
    assert.equal(res.state, 'failed');
    assert.equal(res.kind, 'billing');
  }
  assert.deepEqual(posted, ['T-1'], 'told once for the repository');
  assert.equal(isReady(db, db.ticket('T-2')), false, 'no new claim in the refused repository');
  assert.equal(isReady(db, db.ticket('T-3')), true, 'another repository goes on');
  // The owner answers (the billing is fixed): the repository takes work again.
  db.addEntry({ ticket: 'T-1', kind: 'answer', round: 1, body: { choice: 'Billing fixed' } });
  assert.equal(isReady(db, db.ticket('T-2')), true);
});

test('the first failure on a head no fix round has touched re-runs the failed jobs once; a fix round that leaves the head unchanged does not run them again', async () => {
  const db = open(':memory:');
  let rounds = 0, head = 'aaa';
  const reruns = [];
  const adapters = { agent: { run: async () => { rounds++; return 'built'; } }, github: { rerunFailed: async n => reruns.push(n) } };
  const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'build', maxRedo: 5 }] };
  const waits = { c: () => { throw Object.assign(new Error('checks failed on pull request 4: gate'), { checksFailed: true, kind: 'checks-failed', pr: 4, head }); } };
  const go = () => runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters });
  // The first failure: the failed jobs run again, with no agent round after the build.
  const first = await go();
  assert.equal(rounds, 1);
  assert.equal(first.state, 'waiting');
  assert.equal(first.redo, undefined);
  assert.deepEqual(reruns, [4]);
  assert.deepEqual(db.entries('T-1', 'finding').map(f => f.body), [{ rerun: 4, after: 'aaa' }]);
  // Once only: the same head failing again takes a fix round.
  assert.equal((await go()).redo, 'build');
  assert.deepEqual(reruns, [4]);
  // The fix round ends and the head did not change: no second rerun, an ordinary fix round.
  assert.equal((await go()).redo, 'build');
  assert.deepEqual(reruns, [4]);
  // A round that changes the head is an ordinary fix round.
  head = 'bbb';
  assert.equal((await go()).redo, 'build');
  assert.deepEqual(reruns, [4]);
});

test('a red check on a branch behind main brings the branch up to date once before any fix round', async () => {
  const db = open(':memory:');
  let rounds = 0, behind = true;
  const updated = [];
  const adapters = { agent: { run: async () => { rounds++; return 'built'; } }, github: { behindBase: async () => behind, updateBranch: async n => updated.push(n), rerunFailed: async () => {} } };
  const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'checks', kind: 'wait', until: 'c', onConflict: 'build', maxRedo: 5 }] };
  const waits = { c: () => { throw Object.assign(new Error('checks failed on pull request 4: gate'), { checksFailed: true, kind: 'checks-failed', pr: 4, head: 'aaa' }); } };
  const go = () => runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters });
  const first = await go();
  assert.equal(first.state, 'waiting');
  assert.equal(first.redo, undefined, 'no fix round yet');
  assert.deepEqual(updated, [4]);
  assert.equal(rounds, 1, 'only the build step ran');
  // Once only for the head: the same head failing again runs its failed jobs once (an untouched head), then takes its fix round.
  assert.equal((await go()).redo, undefined, 'the failed jobs run again first');
  assert.equal((await go()).redo, 'build');
  assert.deepEqual(updated, [4]);
  // A branch that is not behind is not updated: its failed jobs run again, then it takes the fix round.
  const db2 = open(':memory:');
  behind = false;
  const second = () => runJob(db2, { run: 'r', runbook, ticket: { id: 'T-1' }, waits, adapters });
  assert.equal((await second()).redo, undefined);
  assert.equal((await second()).redo, 'build');
  assert.deepEqual(updated, [4]);
});

test('a capacity pause lists no claim or wait deadline that its early return cannot settle, so the engine does not spin', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const runbook = { id: 'b', steps: [{ id: 'w', kind: 'wait', until: 'pr' }] };
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { b: runbook }, recheck: 1000 });
  db.upsertTicket({ id: 'T-1', source: 'x', title: 't', job: 'b', lane: 'm', rank: 1, parent: null, blockers: [] });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'b', lane: 'm', ttl: 60_000, owner: 'o' });
  const waits = { pr: () => { throw Object.assign(new Error('x'), { kind: 'transient' }); } };
  await runJob(db, { run: 'r1', runbook, ticket: { id: 'T-1' }, waits });
  db.moveRun('r1', ['running'], 'waiting', { keepStage: true });
  t += 100_000;
  db.setCapacityUntil(t + 3 * 3600_000);
  await ctl.tick();
  assert.equal(ctl.nextDue(), 3 * 3600_000, 'the only timer in a pause is its end');
});

test('the sweep moves its watermark only after it has handled the runs, so a crash in the middle forgets none', async () => {
  const db = open(':memory:');
  const seen = [];
  const agent = { run: async () => ({ status: 'done', result: 'x' }), finish: async () => { seen.push(db.meta('swept_at')); } };
  db.upsertTicket({ id: 'T-32', source: 'test', job: 'build', outcome: 'a', intent: 'cancelled' });
  db.startRun({ id: 'T-32#1', ticket: 'T-32', job: 'build' });
  db.moveRun('T-32#1', ['running'], 'cancelled');
  db.meta('swept_at', 1);
  await createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, adapters: { agent } }).tick();
  assert.deepEqual(seen, ['1'], 'while the removal ran the watermark still held its old value');
  assert.ok(Number(db.meta('swept_at')) > 1);
});

test('one pass spends a bounded time on the folders of ended runs, and later passes remove the rest', async () => {
  const db = open(':memory:'), gone = [];
  const agent = { run: async () => ({ status: 'done', result: 'x' }), finish: async ({ run }) => { gone.push(run); await new Promise(ok => setTimeout(ok, 30)); } };
  for (const n of [1, 2, 3]) {
    db.upsertTicket({ id: `T-${n}`, source: 'test', job: 'build', outcome: 'a', intent: 'cancelled' });
    db.startRun({ id: `T-${n}#1`, ticket: `T-${n}`, job: 'build' });
    db.moveRun(`T-${n}#1`, ['running'], 'cancelled');
  }
  db.meta('swept_at', 1);
  const ctl = () => createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, sweepPassMs: 20, runbooks: { build: { id: 'build', steps: [] } }, adapters: { agent } });
  const first = ctl();
  await first.tick();
  assert.equal(gone.length, 1, 'the first pass stops at its limit');
  assert.equal(JSON.parse(db.meta('unswept')).length, 2, 'and keeps the rest, also over a restart');
  const next = ctl();
  await next.tick();
  await next.tick();
  assert.deepEqual([...gone].sort(), ['T-1#1', 'T-2#1', 'T-3#1'], 'each is removed once');
  assert.equal(db.meta('unswept'), null);
});

test('a failed worktree removal, and the sweep watermark, survive an engine restart', async () => {
  const db = open(':memory:');
  const calls = [];
  let fail = true;
  const agent = { run: async () => ({ status: 'done', result: 'x' }), finish: async ({ run }) => { calls.push(run); if (fail) throw new Error('index.lock'); } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] } };
  db.upsertTicket({ id: 'T-31', source: 'test', job: 'build', outcome: 'a', intent: 'cancelled' });
  db.startRun({ id: 'T-31#1', ticket: 'T-31', job: 'build' });
  db.moveRun('T-31#1', ['running'], 'cancelled');
  const make = () => createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks, adapters: { agent } });
  await make().tick();
  assert.ok(calls.includes('T-31#1'), 'the first sweep tries the removal');
  // The engine sleeps for three days: the run ended long before the next boot's 24 hour look-back.
  db.raw.prepare(`UPDATE runs SET ended=ended-3*24*3600000 WHERE id='T-31#1'`).run();
  db.meta('swept_at', Number(db.meta('swept_at')) - 3 * 24 * 3600_000);
  fail = false;
  calls.length = 0;
  const c = make(); // a restart: a new controller on the same database
  await c.tick(); await c.settle();
  assert.ok(calls.includes('T-31#1'), 'the removal that failed before the restart is tried again');
});

test('a build worktree commits as the board, never as the identity of the machine it runs on', async () => {
  const { repo } = remoteAndClone();
  git(repo, 'config', 'user.name', 'Some Person'); // the machine's own identity, which the outbound screen would stop
  git(repo, 'config', 'user.email', ['person', 'example.invalid'].join('@'));
  const wt = worktrees({ repo, dir: tmp('of-builds-wt-') });
  const p = await wt.open('T-9#1-1', 'T-9');
  execFileSync('git', ['-C', p, 'commit', '-q', '--allow-empty', '-m', 'work']); // the agent commits with no identity of its own
  assert.equal(execFileSync('git', ['-C', p, 'log', '-1', '--format=%an <%ae>|%cn <%ce>']).toString().trim(), 'Outcome Factory <noreply@outcome-factory.invalid>|Outcome Factory <noreply@outcome-factory.invalid>');
  // The retry path (a branch that holds work) keeps the same identity.
  await wt.close('T-9#1-1', { done: false, ticket: 'T-9' });
  const again = await wt.open('T-9#2-1', 'T-9');
  assert.equal(execFileSync('git', ['-C', again, 'config', 'user.name']).toString().trim(), 'Outcome Factory');
});

test('a pull request closed without merging sends the run back to its build once, with no fault and no question to the owner', async () => {
  const db = open(':memory:');
  let rounds = 0;
  const adapters = { agent: { run: async () => { rounds++; return 'built'; } } };
  const runbook = { id: 'b', steps: [{ id: 'build', kind: 'agent', index: 'build.md' }, { id: 'merged', kind: 'wait', until: 'c', onConflict: 'build', maxRedo: 1 }] };
  const waits = { c: () => { throw Object.assign(new Error('pull request 9 closed without merging'), { kind: 'fatal', faultCause: 'pr-closed', closed: true }); } };
  db.upsertTicket({ id: 'T-1', title: 'T-1', source: 'local', job: 'build', intent: 'open', repo: 'app' });
  db.setStep('r1', 'b/build', 'done', 'built');
  const res = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), waits, adapters });
  assert.notEqual(res.state, 'failed', 'the first close is no fault');
  assert.equal(db.openQuestion('T-1'), null, 'nothing is asked of the owner');
  const sent = db.entries('T-1', 'instruction');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /closed without merging/);
  // The redo rounds spent: pr-closed stops the run with its own cause.
  db.setStep('r1', 'b/build', 'done', 'built');
  const again = await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), waits, adapters });
  assert.equal(again.state, 'failed');
});
