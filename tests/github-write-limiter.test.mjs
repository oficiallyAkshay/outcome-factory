// Every GitHub write takes a turn from the kernel limiter through one function (src/github-write.mjs). A write that does not is
// refused, and its error names the limiter. A merge or a status is not held behind a queue of new pull requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hold, SERVICES } from '../src/limiter.mjs';
import { writeKind, refuseSkipped, write } from '../src/github-write.mjs';
import { writeLimiter } from '../src/pr-limit.mjs';
import { github, useKernel } from '../adapters/github.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { githubIssues } from '../adapters/tracker/github-issues.mjs';
import { fakeGithubIssues } from './fixtures/fake-github-issues.mjs';
import { screened } from '../src/engine.mjs';

useKernel(createKernel);

const mk = () => { let t = 1_000_000_000_000; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; } }; };

// One planted write of each kind: the command, and the kind the limiter names it by.
const PLANTED = [
  ['gh', ['pr', 'create', '--title', 'x'], 'pr.new'],
  ['gh', ['pr', 'edit', '4', '--body', 'x'], 'pr.edit'],
  ['gh', ['pr', 'close', '4'], 'pr.close'],
  ['gh', ['pr', 'merge', '4', '--squash'], 'pr.merge'],
  ['gh', ['pr', 'merge', '4', '--disable-auto'], 'pr.merge'],
  ['gh', ['pr', 'comment', '4', '--body', 'x'], 'pr.comment'],
  ['gh', ['issue', 'create', '--title', 'x'], 'issue.create'],
  ['gh', ['issue', 'comment', '4', '--body', 'x'], 'issue.comment'],
  ['gh', ['issue', 'edit', '4', '--title', 'x'], 'issue.edit'],
  ['gh', ['issue', 'close', '4'], 'issue.close'],
  ['gh', ['release', 'create', 'v1'], 'release.create'],
  ['gh', ['repo', 'create', 'o/r', '--private'], 'repo.create'],
  ['gh', ['run', 'rerun', '9', '--failed'], 'run.rerun'],
  ['gh', ['workflow', 'run', 'release.yml'], 'workflow.run'],
  ['gh', ['api', 'repos/o/r/statuses/abc', '-f', 'state=success'], 'status'],
  ['gh', ['api', '-X', 'PUT', 'repos/o/r/pulls/4/merge', '-f', 'sha=abc'], 'pr.merge'],
  ['gh', ['api', '-X', 'PUT', 'repos/o/r/pulls/4/update-branch'], 'pr.update'],
  ['gh', ['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/b'], 'branch.delete'],
  ['gh', ['api', 'repos/o/r/hooks', '--method', 'POST', '--input', '-'], 'api.post'],
  ['gh', ['api', '-X', 'PATCH', 'repos/o/r', '-F', 'allow_auto_merge=true'], 'api.patch'],
  ['gh', ['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } }'], 'graphql.mutation'],
  ['git', ['push', 'origin', 'HEAD:refs/heads/b'], 'git.push'],
  ['git', ['-C', '/tmp/x', 'push', '-q', 'origin', 'HEAD:refs/heads/b'], 'git.push'],
];

test('a planted write of each kind that skips the limiter is refused, and the error names the limiter', async () => {
  for (const [cmd, args, kind] of PLANTED) {
    assert.equal(writeKind(cmd, args), kind, `${cmd} ${args.join(' ')} is a ${kind} write`);
    let ran = 0;
    const run = refuseSkipped(async () => { ran++; return ''; });
    await assert.rejects(() => run(cmd, args), e => e.skippedLimiter && /limiter/.test(e.message) && e.message.includes(kind), `${kind} is refused`);
    assert.equal(ran, 0, `${kind} never went out`);
    // the same write through the one function goes out
    await write(null, kind, `k:${kind}`, () => run(cmd, args));
    assert.equal(ran, 1, `${kind} goes out through write()`);
    // a write of one kind does not carry a write of another kind
    await assert.rejects(() => write(null, 'other.kind', 'k', () => run(cmd, args)), /limiter/);
  }
});

test('a read is never taken for a write', async () => {
  for (const [cmd, args] of [['gh', ['api', 'repos/o/r/pulls/4']], ['gh', ['api', 'rate_limit']], ['gh', ['api', 'graphql', '-f', 'query=query { viewer { login } }']], ['gh', ['api', '-X', 'GET', 'search/issues', '-f', 'q=x']],
    ['gh', ['pr', 'view', '4']], ['gh', ['pr', 'list']], ['gh', ['run', 'view', '9', '--log-failed']], ['gh', ['release', 'view', 'v1']], ['gh', ['repo', 'view', 'o/r']], ['gh', ['auth', 'token']], ['git', ['fetch', 'origin']], ['git', ['ls-remote', 'origin']]])
    assert.equal(writeKind(cmd, args), null, `${cmd} ${args.join(' ')}`);
});

test('a merge or a status is held by the shared caps only, never behind a queue of new pull requests', () => {
  const f = mk();
  for (let i = 0; i < 5; i++) hold(f.db, 'github', 'pr.new', `r${i}`); // the first goes now, four wait their turns, 72 seconds apart
  assert.equal(hold(f.db, 'github', 'pr.merge', 'merge:1'), null, 'a merge goes at once');
  assert.equal(hold(f.db, 'github', 'status', 'status:1'), null, 'a status goes at once');
  // the caps still hold: a minute's turns are all taken, so the next write of any kind waits until the minute has room
  const capped = { ...SERVICES, github: { ...SERVICES.github, perMinute: 3 } };
  const g = mk(), go = (kind, key) => hold(g.db, 'github', kind, key, { rows: capped });
  assert.equal(go('status', 'a'), null); assert.equal(go('status', 'b'), null); assert.equal(go('pr.merge', 'c'), null);
  const held = go('pr.merge', 'd');
  assert.equal(held.kind, 'pace');
  assert.ok(held.at - g.db.now() > 50_000 && held.at - g.db.now() <= 60_000);
});

test('450 writes go out in an hour, under the 500 GitHub allows, and the next one waits', () => {
  const f = mk();
  for (let i = 0; i < 450; i++) { assert.equal(hold(f.db, 'github', 'status', `s${i}`), null, `write ${i + 1} goes at once`); f.at(7_000); }
  assert.equal(hold(f.db, 'github', 'status', 'one more')?.kind, 'pace');
});

test('a pull request that is not armed is not disarmed again: no write goes out', async () => {
  const writes = async (auto, state = 'open') => {
    const calls = [], run = async (cmd, args) => { calls.push(args.join(' ')); return args[0] === 'api' ? JSON.stringify({ number: 4, state, auto_merge: auto, head: { sha: 'abc', ref: 'b' }, base: { ref: 'main' } }) : ''; };
    await github({ repo: 'o/r', run, limiter: writeLimiter(mk().db) }).disarmMerge(4);
    return calls.filter(c => c.includes('--disable-auto')).length;
  };
  assert.equal(await writes(null), 0);
  assert.equal(await writes({ merge_method: 'squash' }), 1);
  assert.equal(await writes(undefined), 1, 'not said: disarmed to be safe');
});

// A gh that answers every call, and keeps what it was asked.
const fakeRun = () => { const calls = []; const run = async (cmd, args) => { calls.push([cmd, ...args]); return args[0] === 'release' && args[1] === 'view' ? Promise.reject(new Error('release not found')) : args[0] === 'api' && !args.some(a => a === '-X' || a === '-f') ? '{"allow_squash_merge":true}' : args[0] === 'pr' ? '{"state":"OPEN"}' : ''; }; return { run, calls }; };

test('each write of the GitHub adapter takes its turn, and is on the limiter record with its kind', async () => {
  const f = mk(), r = fakeRun(), hub = github({ repo: 'o/r', run: r.run, limiter: writeLimiter(f.db) });
  await hub.status({ branch: 'b', commit: 'abc', context: 'c' });
  await hub.closePr(4, 'done');
  await hub.startRelease();
  await hub.deleteBranch('b');
  await hub.release({ tag: 'v1' });
  await hub.rerun('https://github.com/o/r/actions/runs/9/job/1');
  await hub.disarmMerge(4);
  await hub.updateBranch(4);
  const turns = f.db.limitLogs({ service: 'github', event: 'turn' }).map(x => x.kind);
  assert.deepEqual(turns, ['status', 'pr.close', 'workflow.run', 'branch.delete', 'release.create', 'run.rerun', 'pr.merge', 'pr.update']);
  assert.equal(r.calls.filter(c => c[1] === 'pr' || c[1] === 'api' || c[1] === 'workflow' || c[1] === 'release' || c[1] === 'run').length > 0, true);
});

test('a write the limiter holds is not sent, and its step is held with the next try', async () => {
  const f = mk(), r = fakeRun(), limiter = writeLimiter(f.db), hub = github({ repo: 'o/r', run: r.run, limiter });
  limiter.settle('status', 'x', new Error('was submitted too quickly')); // GitHub refused: a shared wait is set
  await assert.rejects(() => hub.closePr(4, 'done'), e => e.retryAt > f.db.now() && /next try is at/.test(e.message));
  assert.equal(r.calls.filter(c => c[1] === 'pr' && c[2] === 'close').length, 0, 'nothing went out while the wait stood');
});

test('a GitHub Issues write (a mutation) takes a turn; a read does not', async () => {
  const f = mk(), api = fakeGithubIssues(), tracker = githubIssues({ apiKey: 'test-key', repo: 'o/r', team: 'GH', fetchImpl: api.fetchImpl, limiter: writeLimiter(f.db) });
  api.add({ title: 'A', labels: ['for-of'] });
  await tracker.read('GH-1');
  assert.deepEqual(f.db.limitLogs({ service: 'github' }), [], 'a read takes no turn');
  await tracker.comment('GH-1', 'hello', 'k1');
  assert.ok(f.db.limitLogs({ service: 'github', event: 'turn' }).every(x => x.kind === 'graphql.mutation') && f.db.limitLogs({ service: 'github', event: 'turn' }).length >= 1);
});

test('a write that fails for another reason is on the limiter record with its kind and its cause', async () => {
  const f = mk(), limiter = writeLimiter(f.db);
  const run = async (cmd, args) => { if (args.includes('statuses/abc') || /statuses\/abc/.test(args.join(' '))) throw new Error('gh: No commit found for SHA: abc (HTTP 422)'); return ''; };
  const hub = github({ repo: 'o/r', run, limiter });
  await assert.rejects(() => hub.status({ branch: 'b', commit: 'abc', context: 'c' }), /No commit found/);
  const faults = f.db.limitFaults({ service: 'github' });
  assert.equal(faults.length, 1);
  assert.equal(faults[0].kind, 'status');
  assert.match(faults[0].cause, /http 422: .*No commit found/);
  assert.equal(f.db.limitLogs({ event: 'turn' }).length, 1, 'the turn is on the record too');
  // a pass and a refusal are no fault
  limiter.settle('status', 'k1', null); limiter.settle('status', 'k2', new Error('was submitted too quickly'));
  assert.equal(f.db.limitFaults().length, 1);
});

test('a branch that is already gone is not deleted again: no write, no turn', async () => {
  const f = mk(), calls = [];
  const run = async (cmd, args) => { calls.push(args.join(' ')); if (args.includes('-X')) return ''; throw new Error('gh: Not Found (HTTP 404)'); };
  const hub = github({ repo: 'o/r', run, limiter: writeLimiter(f.db) });
  await hub.deleteBranch('gone');
  assert.equal(calls.some(c => c.includes('-X DELETE')), false, 'no delete went out');
  assert.deepEqual(f.db.limitLogs({ event: 'turn' }), [], 'no turn was taken');
});

test('a head whose screen status failed is not posted again at the next tick', async () => {
  const f = mk(), posted = [];
  const hub = {
    slug: 'o/r', prHeads: async () => [{ number: 7, commit: 'abc', branch: 'fork', contexts: [] }], fetchPr: async () => {},
    diff: async () => '', tip: async () => 'abc',
    status: async a => { posted.push(a.commit); throw new Error('No commit found for SHA (HTTP 422)'); },
  };
  const out = screened({ github: hub }, { screen: { status: 'public-scan', tracker: false }, db: f.db });
  const quiet = console.error; console.error = () => {};
  try { await out.screenOpen(); await out.screenOpen(); await out.screenOpen(); } finally { console.error = quiet; }
  assert.equal(posted.length, 1, 'one try for this head, not one a tick');
});

test('disarming a pull request GitHub cannot resolve is nothing to do, not a fault', async () => {
  const f = mk(), msg = 'GraphQL: Could not resolve to a PullRequest with the number of 404. (repository.pullRequest)';
  const run = async (cmd, args) => { if (args[0] === 'pr') throw new Error(`gh exited 1: ${msg}`); return ''; };
  const hub = github({ repo: 'o/r', run, limiter: writeLimiter(f.db) });
  await hub.disarmMerge(404);
  const other = github({ repo: 'o/r', run: async (c, a) => { if (a[0] === 'pr' && a[1] === 'merge') throw new Error('gh exited 1: boom'); return '{"state":"OPEN"}'; }, limiter: writeLimiter(f.db) });
  await assert.rejects(() => other.disarmMerge(5), /boom/);
});
