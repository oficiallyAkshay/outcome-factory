// Defects a real run found (a live board ticket through the engine): the agent never got the ticket's text,
// and a relative index path pointed nowhere once the agent ran in a worktree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { open } from '../src/db.mjs';
import { loadConfig } from '../src/config.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { GH } from './fixtures/gh-errors.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
const echo = ({ updated, change, ...row }) => row; // a tracker's echo of a ticket carries no derived field
const asTicket = ({ stage, ...t }) => ({ ...t, source: 'linear' }); // the tracker's stage hint is the controller's, not a ticket field

test('a ticket keeps its body through the database, also across a stage change', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title: 'Fix it', body: 'Current: x. Expected: y.' });
  db.setIntent('T-1', 'open');
  assert.equal(db.ticket('T-1').body, 'Current: x. Expected: y.');
});

test('the agent prompt carries the ticket body', async () => {
  let prompt;
  const agent = cliAgent({ run: async (cmd, args, opts) => { prompt = opts.input; return '{"type":"result","subtype":"success","result":"RESULT: {\\\"status\\\":\\\"done\\\",\\\"result\\\":\\\"done\\\"}"}\n'; } });
  await agent.run({ run: 'r', step: { id: 's' }, index: '/abs/build.md', ticket: { id: 'T-1', title: 'Fix it', body: 'Current: x. Expected: y.' }, outputs: {} });
  assert.match(prompt, /Current: x\. Expected: y\./);
});

test('the Linear pull maps the description to the ticket body', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const i = { identifier: 'T-1', title: 'Fix it', description: 'Do the thing.', sortOrder: 1, state: { name: 'Todo', type: 'unstarted' },
    parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  assert.equal(t.toTicket(i).body, 'Do the thing.');
});

test('an agent step index path is made absolute against the config folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  mkdirSync(join(dir, 'runbooks'));
  writeFileSync(join(dir, 'outcome-factory.json'), '{}');
  writeFileSync(join(dir, 'runbooks', 'build.json'), JSON.stringify({ id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'index/build.md' }] }));
  const idx = loadConfig(join(dir, 'outcome-factory.json')).runbooks.build.steps[0].index;
  assert.ok(isAbsolute(idx));
  assert.equal(idx, join(dir, 'index/build.md'));
});

test('a rate-limited step waits for the reset, then resumes there; earlier steps do not run again', async () => {
  const { createController } = await import('../src/controller.mjs');
  const { RateLimited } = await import('../adapters/github.mjs');
  let clock = 1_000_000;
  const db = open(':memory:', { now: () => clock });
  let made = 0, opened = 0;
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'pr', kind: 'code', run: 'pr' }] } };
  const code = { make: () => ++made, pr: () => { if (++opened === 1) throw new RateLimited(clock + 60_000); return 'pr'; } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, code });
  db.upsertTicket({ id: 'X-1', source: 's', job: 'build', intent: 'open' });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('X-1').stage, 'waiting');
  clock += 30_000; await c.tick(); await c.settle();
  assert.equal(opened, 1, 'no retry before the reset');
  clock += 31_000; await c.tick(); await c.settle();
  assert.equal(db.ticket('X-1').stage, 'done');
  assert.equal(made, 1);
  assert.equal(opened, 2);
});

test('push sends the run branch, not the HEAD of the checkout it runs in', async () => {
  const { execFileSync } = await import('node:child_process');
  const { github } = await import('../adapters/github.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-push-'));
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  const repo = join(dir, 'repo');
  git(dir, 'clone', '-q', join(dir, 'remote.git'), 'repo');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  git(repo, 'worktree', 'add', '-q', '-b', 'of/run-1', join(dir, 'wt'));
  git(join(dir, 'wt'), '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'the work');
  await github({ repo: 'o/r', cwd: repo, guard: { call: f => f() } }).push({ branch: 'of/run-1' });
  assert.equal(git(join(dir, 'remote.git'), 'log', '-1', '--format=%s', 'of/run-1'), 'the work');
});

test('arming a merge in a repository that forbids squash arms again with a method it allows', async () => {
  const { github } = await import('../adapters/github.mjs');
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('headRefOid')) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (line.includes('rev-parse')) return 'abc';
    if (line.includes('--squash')) throw GH.methodRefused();
    if (line.includes('repo view')) return JSON.stringify({ squashMergeAllowed: false, rebaseMergeAllowed: true, mergeCommitAllowed: false });
    return '';
  };
  assert.equal(await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(9), 'armed');
  assert.ok(calls.includes('gh pr merge 9 --auto --rebase --match-head-commit abc --repo o/r'));
  assert.ok(!calls.some(c => /pr merge 9 --(squash|rebase) --match-head-commit abc --repo/.test(c)), 'never merges at once');
});

test('a pull request whose checks already passed also merges with a method the repository allows', async () => {
  const { github } = await import('../adapters/github.mjs');
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('headRefOid')) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (line.includes('rev-parse')) return 'abc';
    if (line.includes('--squash')) throw GH.squashRefused();
    if (line.includes('repo view')) return JSON.stringify({ squashMergeAllowed: false, rebaseMergeAllowed: true, mergeCommitAllowed: false });
    return '';
  };
  assert.equal(await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(9), 'armed');
  assert.ok(calls.includes('gh pr merge 9 --auto --rebase --match-head-commit abc --repo o/r'));
});

test('a canceled Linear issue becomes a ticket the database accepts', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const i = { identifier: 'T-9', title: 'Dropped', sortOrder: 1, state: { name: 'Canceled', type: 'canceled' },
    parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  const db = open(':memory:');
  db.upsertTicket(asTicket(t.toTicket(i)));
  assert.equal(db.ticket('T-9').stage, 'stopped');
});

test('a description past the cap is cut, not refused', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const i = { identifier: 'T-8', title: 'Long', description: 'x'.repeat(150_000), sortOrder: 1, state: { name: 'Todo', type: 'unstarted' },
    parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  const db = open(':memory:');
  db.upsertTicket(asTicket(t.toTicket(i)));
  assert.equal(db.ticket('T-8').body.length, 100_000);
});

test('a duplicate Linear issue is never ready work', () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const i = { identifier: 'T-7', title: 'Same as T-6', sortOrder: 1, state: { name: 'Duplicate', type: 'duplicate' },
    parent: null, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  assert.equal(t.toTicket(i).intent, 'cancelled');
});

test('a merge conflict sends the run back to its build step with a rebase instruction, then it finishes', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  let made = 0, checked = 0;
  const seen = [];
  const runbooks = { build: { id: 'build', steps: [
    { id: 'make', kind: 'agent', index: '/i.md' },
    { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] } };
  const agent = { run: async ({ instructions }) => { made++; seen.push(...instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { if (++checked === 1) throw Object.assign(new Error('merge conflict on pull request 7'), { conflict: true }); return true; } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, waits, adapters: { agent } });
  db.upsertTicket({ id: 'C-1', source: 's', job: 'build', intent: 'open' });
  for (let i = 0; i < 3 && db.ticket('C-1').stage !== 'done'; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.ticket('C-1').stage, 'done');
  assert.equal(made, 2);
  assert.match(seen.join(' '), /merge origin\/main into this branch/);
});

test('failed checks send the run back to its build step with the failing checks named, then it finishes', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  let made = 0, checked = 0;
  const seen = [];
  const runbooks = { build: { id: 'build', steps: [
    { id: 'make', kind: 'agent', index: '/i.md' },
    { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] } };
  const agent = { run: async ({ instructions }) => { made++; seen.push(...instructions); return { status: 'done', result: 'ok' }; } };
  const waits = { merged: () => { if (++checked === 1) throw Object.assign(new Error('checks failed on pull request 7: gate'), { checksFailed: true }); return true; } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, waits, adapters: { agent } });
  db.upsertTicket({ id: 'C-3', source: 's', job: 'build', intent: 'open' });
  for (let i = 0; i < 3 && db.ticket('C-3').stage !== 'done'; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.ticket('C-3').stage, 'done');
  assert.equal(made, 2);
  assert.match(seen.join(' '), /checks failed on pull request 7: gate/);
});

test('a conflict with no onConflict and no place to file a fix asks no one, holds the step with an alarm and does not stop the ticket', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] } };
  const waits = { merged: () => { throw Object.assign(new Error('merge conflict on pull request 7'), { conflict: true }); } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, waits });
  db.upsertTicket({ id: 'C-2', source: 's', job: 'build', intent: 'open' });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('C-2').stage, 'waiting');
  assert.equal(db.openQuestion('C-2'), null, 'a failure of no owner class is never asked');
  const alarms = db.alarms().filter(x => x.key.startsWith('engine:stuck:C-2:'));
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /merge conflict on pull request 7/);
});

test('a repo: label routes the ticket, and steps reach that repository', async () => {
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl: async () => ({}) });
  const i = { identifier: 'T-5', title: 'Fix', sortOrder: 1, state: { name: 'To Do', type: 'unstarted' },
    parent: null, project: null, labels: { nodes: [{ name: 'repo:leakgate' }] }, inverseRelations: { nodes: [] } };
  assert.equal(t.toTicket(i).repo, 'leakgate');
  const db = open(':memory:');
  db.upsertTicket(asTicket(t.toTicket(i)));
  assert.equal(db.ticket('T-5').repo, 'leakgate');
  const { buildEngine } = await import('../src/engine.mjs');
  const cfg = { db: ':memory:', adapters: { repos: { leakgate: { path: '/r/leakgate', github: 'o/leakgate' }, boomerang: { path: '/r/boomerang', github: 'o/boomerang' } } } };
  const { adapters } = await buildEngine({ ...cfg, runbooks: {}, workflows: {} }, { db });
  assert.equal(adapters.githubFor({ id: 'T-5', repo: 'boomerang' }), adapters.githubFor({ id: 'T-6', repo: 'boomerang' }));
  assert.notEqual(adapters.githubFor({ id: 'T-5', repo: 'leakgate' }), adapters.githubFor({ id: 'T-6', repo: 'boomerang' }));
  assert.throws(() => adapters.githubFor({ id: 'T-7', repo: 'nope' }), /no known repo/);
  await assert.rejects(adapters.agent.run({ ticket: { id: 'T-7', repo: 'nope' } }), /no repo nope/);
});

test('outcomeFrom parent makes the conductor the outcome, so a lane can take one column of conductors', () => {
  const t = linear({ apiKey: 'k', team: 'T', outcomeFrom: 'parent', fetchImpl: async () => ({}) });
  const base = { title: 'x', sortOrder: 1, state: { name: 'To Do', type: 'unstarted' }, project: { name: 'Board' }, labels: { nodes: [] }, inverseRelations: { nodes: [] } };
  assert.equal(t.toTicket({ ...base, identifier: 'T-2', parent: { identifier: 'T-1' } }).outcome, 'T-1');
  assert.equal(t.toTicket({ ...base, identifier: 'T-1', parent: null }).outcome, 'T-1');
});

test('neither the first pull nor a later one takes tracker comments as notes', async () => {
  let comments = [{ id: 'c1', body: 'old', createdAt: '2026-01-01T00:00:00.000Z' }];
  let updatedAt = '2026-01-02T00:00:00.000Z';
  const fetchImpl = async () => ({ ok: true, headers: new Map(), json: async () => ({ data: { issues: { pageInfo: { hasNextPage: false },
    nodes: [{ id: 'u', identifier: 'T-1', title: 't', sortOrder: 1, updatedAt, state: { name: 'To Do', type: 'unstarted' }, parent: null, project: null,
      labels: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: comments } }] } } }) });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  const db = open(':memory:');
  const first = await t.pull(db);
  first.commit(); // the caller stored the events, so the read position moves
  assert.equal(first.filter(e => e.type === 'note').length, 0);
  comments = [...comments, { id: 'c2', body: 'new', createdAt: '2026-01-03T00:00:00.000Z' }];
  updatedAt = '2026-01-03T00:00:00.000Z';
  const notes = (await t.pull(db)).filter(e => e.type === 'note');
  assert.deepEqual(notes, []);
});

test('a note on a ticket the engine does not work is kept, and no agent reads it', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  let reads = 0;
  const agent = { interpret: async () => { reads++; return { kind: 'answer', text: 'x' }; } };
  const c = createController(db, { lanes: [], slots: 0, adapters: { agent } });
  db.upsertTicket({ id: 'B-1', source: 's' });
  db.addEvent({ key: 'n1', source: 'linear', type: 'note', ticket: 'B-1', payload: { text: 'a bot comment' } });
  await c.tick();
  assert.equal(reads, 0);
  assert.equal(db.entries('B-1', 'note').length, 1);
});

test('a ticket with children is an outcome, never build work', () => {
  const t = linear({ apiKey: 'k', team: 'T', outcomeFrom: 'parent', fetchImpl: async () => ({}) });
  const base = { title: 'x', sortOrder: 1, state: { name: 'To Do', type: 'unstarted' }, project: null, labels: { nodes: [] }, inverseRelations: { nodes: [] }, parent: null };
  assert.equal(t.toTicket({ ...base, identifier: 'T-1', children: { nodes: [{ id: 'c' }] } }).job, 'review'); // the review, by default
  assert.equal(t.toTicket({ ...base, identifier: 'T-2', children: { nodes: [] } }).job, 'build');
});

test('in an install that spans repos, a ticket that names an unknown repo is not build work; one that names none keeps its job (src/unstick.mjs finds it)', () => {
  const t = linear({ apiKey: 'k', team: 'T', repos: ['tool-a'], fetchImpl: async () => ({}) });
  const base = { title: 'x', sortOrder: 1, state: { name: 'To Do', type: 'unstarted' }, project: null, inverseRelations: { nodes: [] }, parent: null };
  assert.equal(t.toTicket({ ...base, identifier: 'T-1', labels: { nodes: [] } }).job, 'build');
  assert.equal(t.toTicket({ ...base, identifier: 'T-2', labels: { nodes: [{ name: 'repo:nope' }] } }).job, null);
  assert.equal(t.toTicket({ ...base, identifier: 'T-3', labels: { nodes: [{ name: 'repo:tool-a' }] } }).job, 'build');
});

test('a tracker pull does not overwrite the stage of a ticket the engine is working', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const c = createController(db, { lanes: [], slots: 0 });
  db.upsertTicket({ id: 'W-1', source: 'linear', job: 'build', intent: 'open' });
  db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build' });
  db.moveRun('W-1#1', ['running','waiting'], 'waiting');
  db.setStep('W-1#1', 'build/merged', 'waiting', { retryAt: Date.now() + 3_600_000, until: { kind: 'time', at: Date.now() + 3_600_000 } }); // held, so the tick does not resume it
  // The engine's own "In Progress" push comes back on the next pull as 'running'.
  db.addEvent({ key: 'u1', source: 'linear', type: 'ticket.upsert', ticket: 'W-1', payload: { id: 'W-1', title: 'new title', job: 'build', stage: 'running' } });
  await c.tick();
  assert.equal(db.ticket('W-1').stage, 'waiting');
  assert.equal(db.ticket('W-1').title, 'new title');
  // A close from outside still counts.
  db.addEvent({ key: 'u2', source: 'linear', type: 'ticket.upsert', ticket: 'W-1', payload: { id: 'W-1', job: 'build', stage: 'done' } });
  await c.tick();
  assert.equal(db.ticket('W-1').stage, 'done');
});

test('doctor fails the config when a repo path in adapters.repos does not exist', async () => {
  const { doctor } = await import('../src/setup.mjs');
  const { readFileSync, cpSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'of-doc-'));
  cpSync(fileURLToPath(new URL('../template', import.meta.url)), dir, { recursive: true });
  const file = join(dir, 'outcome-factory.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.adapters.repos = { here: { path: dir, github: 'o/here' }, gone: { path: join(dir, 'no-such-repo'), github: 'o/gone' } };
  writeFileSync(file, JSON.stringify(cfg));
  const d = await doctor(file, { run: async () => '', env: { LINEAR_API_KEY: 'k' }, node: '22.12.0' });
  const line = d.lines.find(l => l.name === 'config');
  assert.equal(line.ok, false);
  assert.match(line.detail, /gone/);
  assert.doesNotMatch(line.detail, /here/);
});

test('a build that changes nothing (main already holds the work) ends done, with no pull request', async () => {
  const { github } = await import('../adapters/github.mjs');
  const { builtins } = await import('../src/steps.mjs');
  const run = async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'ls-remote') return 'abc\trefs/heads/of/b-cd4a8a25abc2\n'; // the branch reached the repo
    if (args.includes('list')) return '[]';
    if (args.includes('create')) throw new Error('gh exited 1: pull request create failed: GraphQL: No commits between main and of/b-cd4a8a25abc2 (createPullRequest)');
    return '';
  };
  const hub = github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } });
  assert.equal(await hub.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), 'no-change');
  const { code, waits } = builtins({ github: hub });
  const outputs = { make: { branch: 'of/b-cd4a8a25abc2' }, push: 'of/b-cd4a8a25abc2', pr: 'no-change' };
  assert.equal(await code['github.pr.arm']({ ticket: { id: 'T-1' }, outputs, step: {} }), null);
  assert.equal(await waits['github.pr.merged']({ ticket: { id: 'T-1' }, outputs, step: {} }), true);
});

test('a repo without auto-merge: arming with pending checks waits, and the merged wait merges once checks pass', async () => {
  const { github, MERGE_LATER } = await import('../adapters/github.mjs');
  const { builtins } = await import('../src/steps.mjs');
  let checks = 'PENDING', merged = false;
  const rollup = () => [{ name: 'gate', status: checks === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: checks === 'PENDING' ? '' : 'SUCCESS' }];
  const run = async (cmd, args) => {
    if (args.some(a => a.startsWith('title,state,headRefName,headRefOid'))) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc', statusCheckRollup: rollup() });
    if (args.includes('rev-parse')) return 'abc';
    if (args.includes('merge')) {
      if (args.includes('--auto')) throw GH.autoOff();
      merged = true; return '';
    }
    if (args.includes('statusCheckRollup') && !args.includes('state,mergeable,mergeStateStatus,statusCheckRollup,url'))
      return JSON.stringify({ statusCheckRollup: rollup() });
    if (args.some(a => String(a).includes('/compare/'))) return JSON.stringify({ files: [], commits: [] });
    if (args.includes('view')) return JSON.stringify({ state: merged ? 'MERGED' : 'OPEN', mergeable: 'MERGEABLE', headRefOid: 'abc', baseRefName: 'main' });
    return '[]';
  };
  const hub = github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } });
  assert.equal(await hub.armMerge(7), MERGE_LATER);
  const { waits } = builtins({ github: hub });
  const db = open();
  db.setPr('T-1#1', 7);
  const ctx = { db, run: 'T-1#1', ticket: { id: 'T-1' }, outputs: { pr: 'https://github.com/o/r/pull/7', arm: MERGE_LATER }, step: {} };
  assert.equal(await waits['github.pr.merged'](ctx), false);
  assert.equal(merged, false);
  checks = 'SUCCESS';
  assert.equal(await waits['github.pr.merged'](ctx), false); // merges now; the next check sees it merged
  assert.equal(merged, true);
  assert.equal(await waits['github.pr.merged'](ctx), true);
});

test('a repo without auto-merge and without squash: the direct merge uses a method the repo allows', async () => {
  const { github } = await import('../adapters/github.mjs');
  let used = null;
  const run = async (cmd, args) => {
    if (args.some(a => a.includes('headRefOid'))) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (args.includes('rev-parse')) return 'abc';
    if (args.includes('merge')) {
      if (args.includes('--auto')) throw GH.autoOffBare();
      if (args.includes('--squash')) throw GH.squashRefused();
      used = args.find(a => /^--(rebase|merge)$/.test(a)); return '';
    }
    if (args.includes('squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed')) return JSON.stringify({ squashMergeAllowed: false, rebaseMergeAllowed: true, mergeCommitAllowed: false });
    if (args.includes('statusCheckRollup')) return JSON.stringify({ statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
    return '[]';
  };
  await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(7);
  assert.equal(used, '--rebase');
});

test('a ruleset refuses squash though the repo flags allow it: arming tries the next method', async () => {
  const { github } = await import('../adapters/github.mjs');
  let used = null;
  const run = async (cmd, args) => {
    if (args.some(a => a.includes('headRefOid'))) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (args.includes('rev-parse')) return 'abc';
    if (args.includes('merge')) {
      if (args.includes('--squash')) throw GH.squashRefused();
      used = args.filter(a => a.startsWith('--') && a !== '--repo').join(' '); return '';
    }
    return '[]';
  };
  assert.equal(await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(7), 'armed');
  assert.equal(used, '--auto --rebase --match-head-commit');
});

test('a conflicting pull request does not fail the arm step; the merged wait sends it back to rebase', async () => {
  const { github, MERGE_LATER } = await import('../adapters/github.mjs');
  const run = async (cmd, args) => {
    if (args.some(a => a.includes('headRefOid'))) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (args.includes('rev-parse')) return 'abc';
    if (args.includes('merge')) throw GH.notMergeable();
    return '[]';
  };
  assert.equal(await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(33), MERGE_LATER);
});

test('Linear write-back: by default a finished ticket moves to Done, a started one to In Progress, and a ticket whose run failed keeps its status with one stop comment', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    const data = /workflowStates/.test(body.query) ? { workflowStates: { nodes: [{ id: 's-prog', name: 'In Progress', type: 'started' }, { id: 's-done', name: 'Done', type: 'completed' }, { id: 's-cancel', name: 'Canceled', type: 'canceled' }] } }
      : /commentCreate/.test(body.query) ? { commentCreate: { success: true } } : { issueUpdate: { success: true } };
    return new Response(JSON.stringify({ data }), { status: 200, headers: new Headers({ 'x-ratelimit-requests-remaining': '1000' }) });
  };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'build' });
  // The stages come from the run: running, waiting, running, done.
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' }); db.refreshStage('T-1');
  for (const [from, to] of [['running', 'waiting'], ['waiting', 'running'], ['running', 'done']]) { db.moveRun('T-1#1', [from], to); db.refreshStage('T-1'); }
  db.upsertTicket({ id: 'T-2', source: 'linear', job: 'build' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build' });
  db.moveRun('T-2#1', ['running'], 'failed'); db.refreshStage('T-2');
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start' });
  await t.push(db);
  const muts = calls.filter(c => /mutation/.test(c.query));
  const moves = muts.filter(c => /issueUpdate/.test(c.query)).map(c => `${c.variables.i}>${c.variables.s}`);
  assert.equal(moves[0], 'T-1>s-prog');
  assert.equal(moves.filter(m => m.startsWith('T-1>')).at(-1), 'T-1>s-done');
  assert.deepEqual(moves.filter(m => m.startsWith('T-2>')), ['T-2>s-prog']); // its run started, then failed: it keeps its status, never Canceled
  const comments = muts.filter(c => /commentCreate/.test(c.query)).map(c => `${c.variables.i}: ${c.variables.b}`);
  assert.equal(comments.length, 1);
  assert.match(comments[0], /^T-2: .*stopped/);
});

test('the report step posts a readable line: the result and the pull request, not a dump', async () => {
  const { builtins } = await import('../src/steps.mjs');
  let posted;
  const { code } = builtins({ tracker: { comment: async (id, text) => { posted = text; } } });
  await code['tracker.comment']({ ticket: { id: 'T-1' }, outputs: { make: { status: 'done', result: 'Fixed the stale text; 172 tests pass', proof: { costUsd: 1.2 } }, pr: 'https://github.com/o/r/pull/9', arm: 'armed', merged: true } });
  assert.equal(posted, 'Done: Fixed the stale text; 172 tests pass\nPull request: https://github.com/o/r/pull/9');
});

test('a direct merge that loses a race with another merge waits and tries again, not fails', async () => {
  const { github, MERGE_LATER } = await import('../adapters/github.mjs');
  const run = async (cmd, args) => {
    if (args.some(a => a.includes('headRefOid'))) return JSON.stringify({ headRefName: 'b', headRefOid: 'abc' });
    if (args.includes('rev-parse')) return 'abc';
    if (args.includes('merge')) throw (args.includes('--auto') ? GH.autoOffBare() : GH.baseModified());
    if (args.includes('statusCheckRollup')) return JSON.stringify({ statusCheckRollup: [{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
    return '[]';
  };
  assert.equal(await github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } }).armMerge(5), MERGE_LATER);
});

test('the config takes a guard (maxLoad, minFree), which the CLI already reads', async () => {
  const { validate } = await import('../src/schema.mjs');
  const { readFileSync } = await import('node:fs');
  const base = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
  assert.deepEqual(validate('config', { ...base, guard: { maxLoad: 4, minFree: 0.1 } }), []);
});

test('a branch that never reached the pull request repo is an error, not "no change"', async () => {
  const { github, NO_CHANGE } = await import('../adapters/github.mjs');
  let remote = '';
  const run = async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'ls-remote') return remote;
    if (args.includes('create')) throw new Error('gh exited 1: pull request create failed: GraphQL: No commits between main and of/b-cd4a8a25abc2 (createPullRequest)');
    return '[]';
  };
  const hub = github({ repo: 'o/public', run, guard: { before: async () => {}, exhausted() {} } });
  await assert.rejects(hub.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), /not in o\/public: the push went elsewhere/);
  remote = 'abc123\trefs/heads/of/b-cd4a8a25abc2\n';
  assert.equal(await hub.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), NO_CHANGE);
});

test('a branch whose pull request merged and was deleted before the pull request step ran is "no change", not "went elsewhere"', async () => {
  const { github, NO_CHANGE } = await import('../adapters/github.mjs');
  const run = async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'ls-remote') return '';
    if (args.includes('create')) throw new Error('gh exited 1: pull request create failed: GraphQL: No commits between main and of/b-cd4a8a25abc2 (createPullRequest)');
    if (args.includes('merged')) return '[{"number":127}]';
    return '[]';
  };
  const hub = github({ repo: 'o/r', run, guard: { before: async () => {}, exhausted() {} } });
  assert.equal(await hub.openPr({ branch: 'of/b-cd4a8a25abc2', title: 't', body: 'b' }), NO_CHANGE);
});

test('doctor fails the config when a repo pushes to another repository than its pull requests open in', async () => {
  const { doctor } = await import('../src/setup.mjs');
  const { readFileSync, cpSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'of-doc-'));
  cpSync(fileURLToPath(new URL('../template', import.meta.url)), dir, { recursive: true });
  const file = join(dir, 'outcome-factory.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.adapters.repos = { tool: { path: dir, github: 'o/tool' } };
  writeFileSync(file, JSON.stringify(cfg));
  const run = async (cmd, args) => (args.includes('get-url') ? 'https://github.com/o/tool-staging.git\n' : '');
  const line = (await doctor(file, { run, env: { LINEAR_API_KEY: 'k' }, node: '22.12.0' })).lines.find(l => l.name === 'config');
  assert.equal(line.ok, false);
  assert.match(line.detail, /tool pushes to o\/tool-staging, not o\/tool/);
});

test('a push the repository refuses goes back to the agent with the reason, then the run goes on', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 's', job: 'build' });
  const runbook = { id: 'build', steps: [
    { id: 'make', kind: 'agent', index: 'i.md' },
    { id: 'push', kind: 'code', run: 'push', onFail: 'make', maxRedo: 1 },
  ] };
  const seen = [];
  let refuse = true;
  const adapters = { agent: { run: async ({ instructions }) => { seen.push(instructions); return { status: 'done' }; } } };
  const code = { push: async () => { if (refuse) throw new Error('git exited 1: biome: errors in changed files. Push aborted.'); return 'b'; } };
  const args = { run: 'r1', runbook, ticket: db.ticket('T-1'), code, adapters };
  assert.equal((await runJob(db, args)).state, 'waiting');
  assert.equal(db.step('r1', 'build/make').state, 'redo');
  refuse = false;
  assert.equal((await runJob(db, args)).state, 'done');
  assert.match(seen[1].join('\n'), /Push aborted/);
  // Once maxRedo is used up, a refusal fails the step.
  refuse = true;
  db.setStep('r1', 'build/push', 'redo');
  assert.equal((await runJob(db, args)).state, 'failed');
});

test('a failed command keeps the tail of its output, not only its last stderr line', async () => {
  const { exec } = await import('../adapters/exec.mjs');
  await assert.rejects(exec('sh', ['-c', 'echo "biome: errors. Push aborted."; echo "error: failed to push" >&2; exit 1']), /Push aborted[\s\S]*failed to push/);
});

test('the pull request body names no ticket, so the engine writes Done itself after the merge', async () => {
  const { builtins } = await import('../src/steps.mjs');
  let body;
  const { code } = builtins({ github: { openPr: async o => { body = o.body; return 'https://github.com/o/r/pull/1'; } } });
  await code['github.pr.open']({ db: open(), run: 'T-7#1', ticket: { id: 'T-7', title: 't' }, outputs: {}, step: {} });
  assert.doesNotMatch(body, /T-7/);
});

test('a pull request with no branch named opens on the ticket branch of the agent adapter prefix', async () => {
  const { builtins } = await import('../src/steps.mjs');
  let branch;
  const { code } = builtins({ agent: { branchPrefix: 'bots/' }, github: { openPr: async o => { branch = o.branch; return 'https://github.com/o/r/pull/1'; } } });
  await code['github.pr.open']({ db: open(), run: 'T-7#1', ticket: { id: 'T-7', title: 't' }, outputs: {}, step: {} });
  assert.equal(branch, branchFor('T-7', 'bots/'));
});

// The run's pull request is one recorded fact, written by the open step. An agent's result that carries a pull request
// url of its own never retargets the arm, the checks or the merge.
test('an agent result naming another pull request never sets the number the merge steps use', async () => {
  const { builtins } = await import('../src/steps.mjs');
  const { runJob } = await import('../src/runner.mjs');
  const db = open();
  db.upsertTicket({ id: 'T-9', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-9#1', ticket: 'T-9', job: 'build' });
  const armed = [];
  const github = { openPr: async () => 'https://github.com/o/r/pull/1', armMerge: async n => { armed.push(n); return 'armed'; } };
  const agent = { run: async () => ({ status: 'done', result: 'x', url: 'https://github.com/o/r/pull/99' }) };
  const { code } = builtins({ github });
  const runbook = { id: 'b', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'open', kind: 'code', run: 'github.pr.open' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' }] };
  const res = await runJob(db, { run: 'T-9#1', runbook, ticket: db.ticket('T-9'), code, adapters: { agent } });
  assert.equal(res.state, 'done');
  assert.equal(db.pr('T-9#1'), 1);
  assert.deepEqual(armed, [1]);
});

test('a tracker reopen of a ticket the engine finished makes it ready for a new build', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open();
  const c = createController(db, { lanes: [], slots: 0 });
  db.upsertTicket({ id: 'D-1', source: 'linear', job: 'build', intent: 'closed' });
  db.startRun({ id: 'D-1#1', ticket: 'D-1', job: 'build' });
  db.moveRun('D-1#1', ['running','waiting'], 'done');
  db.addEvent({ key: 'r1', source: 'linear', type: 'ticket.upsert', ticket: 'D-1', payload: { id: 'D-1', job: 'build', stage: 'ready' } });
  await c.tick();
  assert.equal(db.ticket('D-1').stage, 'ready');
});

test('a run waiting on a merge does not flip its ticket to running and back on each check', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open();
  const runbook = { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'never' }] };
  const c = createController(db, { lanes: [], slots: 1, runbooks: { build: runbook }, waits: { never: async () => false } });
  db.upsertTicket({ id: 'W-2', source: 's', job: 'build', intent: 'open' });
  db.startRun({ id: 'W-2#1', ticket: 'W-2', job: 'build' });
  db.moveRun('W-2#1', ['running','waiting'], 'waiting'); db.refreshStage('W-2');
  const before = db.entries('W-2', 'stage').length;
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.ticket('W-2').stage, 'waiting');
  assert.equal(db.entries('W-2', 'stage').length, before);
});

test('a waiting run whose ticket the tracker closed on merge finishes done and runs its later steps', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  let merged = false, reported = 0;
  const runbooks = { build: { id: 'build', steps: [
    { id: 'merged', kind: 'wait', until: 'merged' },
    { id: 'report', kind: 'code', run: 'report' }] } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks,
    waits: { merged: Object.assign(() => merged, { wake: ['pr.merged'] }) }, code: { report: () => { reported++; return 'ok'; } } });
  db.upsertTicket({ id: 'D-1', source: 's', job: 'build', intent: 'open' });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('D-1').stage, 'waiting');
  // The pull request merges and its closing word moves the ticket to Done in the tracker.
  merged = true;
  db.addEvent({ key: 'e1', source: 'linear', type: 'ticket.upsert', ticket: 'D-1', payload: { ...echo(db.ticket('D-1')), stage: 'done' } });
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('D-1')[0].state, 'waiting');
  db.addEvent({ key: 'e2', source: 'github', type: 'pr.merged', ticket: 'D-1', payload: {} });
  for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); }
  assert.equal(reported, 1);
  assert.equal(db.runsOf('D-1')[0].state, 'done');
  assert.equal(db.ticket('D-1').stage, 'done');
});

test('a waiting run whose ticket the tracker stopped is cancelled', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const runbooks = { build: { id: 'build', steps: [{ id: 'merged', kind: 'wait', until: 'merged' }] } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks,
    waits: { merged: () => false } });
  db.upsertTicket({ id: 'D-2', source: 's', job: 'build', intent: 'open' });
  await c.tick(); await c.settle();
  db.setIntent('D-2', 'cancelled');
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('D-2')[0].state, 'cancelled');
});

test('each step has its own redo limit: refused pushes do not use up the fix tries for failed checks', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = open();
  db.upsertTicket({ id: 'T-9', source: 's', job: 'build' });
  const runbook = { id: 'build', steps: [
    { id: 'make', kind: 'agent', index: 'i.md' },
    { id: 'push', kind: 'code', run: 'push', onFail: 'make', maxRedo: 2 },
    { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make', maxRedo: 2 }] };
  let pushes = 0, checks = 0;
  const adapters = { agent: { run: async () => ({ status: 'done' }) } };
  const code = { push: async () => { if (++pushes <= 2) throw new Error('git exited 1: hook refused'); return 'b'; } };
  const waits = { merged: () => { if (++checks <= 2) throw Object.assign(new Error('checks failed on pull request 1: gate'), { checksFailed: true }); return true; } };
  const args = { run: 'r9', runbook, ticket: db.ticket('T-9'), code, waits, adapters };
  let res;
  for (let i = 0; i < 8; i++) { res = await runJob(db, args); if (res.state !== 'waiting') break; }
  assert.equal(res.state, 'done');
});

test('the repo.check step runs its command in the run\'s worktree and a failure goes back to the agent', async () => {
  const { builtins } = await import('../src/steps.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'of-check-'));
  writeFileSync(join(dir, 'marker'), 'x');
  const { code } = builtins({ agent: { dir: ({ run }) => (run === 'r1' ? dir : null) } });
  const ctx = cmd => ({ run: 'r1', ticket: { id: 'T-1' }, outputs: {}, step: { command: cmd } });
  assert.match(await code['repo.check'](ctx('ls')), /marker/);
  await assert.rejects(code['repo.check'](ctx('echo "not ok 1 - lint"; exit 1')), /not ok 1 - lint/);
});

test('a ticket the engine stopped stays stopped when the tracker still says it is in progress', async () => {
  const { createController } = await import('../src/controller.mjs');
  const db = open(':memory:');
  const c = createController(db, { lanes: [], slots: 1, runbooks: {} });
  db.upsertTicket({ id: 'S-1', source: 'linear', job: 'build', intent: 'open' });
  db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build' });
  db.moveRun('S-1#1', ['running','waiting'], 'failed'); db.refreshStage('S-1');
  db.addEvent({ key: 'e1', source: 'linear', type: 'ticket.upsert', ticket: 'S-1', payload: { ...echo(db.ticket('S-1')), stage: 'running' } });
  await c.tick();
  assert.equal(db.ticket('S-1').stage, 'stopped');
  // Moving it to a ready state in the tracker restarts it.
  db.addEvent({ key: 'e2', source: 'linear', type: 'ticket.upsert', ticket: 'S-1', payload: { ...echo(db.ticket('S-1')), stage: 'ready' } });
  await c.tick();
  assert.equal(db.ticket('S-1').stage, 'ready');
});

test('a failed command keeps its failure lines even when a long passing tail follows them', async () => {
  const { exec } = await import('../adapters/exec.mjs');
  const script = 'echo "not ok 3 - parses a quoted path"; for i in $(seq 1 300); do echo "  ok  [case-$i] passes"; done; exit 1';
  await assert.rejects(exec('sh', ['-c', script]), e => /not ok 3 - parses a quoted path/.test(e.message) && /case-300/.test(e.message));
});

test('the redo after failed checks names the failing tests and leaves the full suite to CI; a conflict does too', async () => {
  const { createController } = await import('../src/controller.mjs');
  for (const conflict of [false, true]) {
    const db = open(':memory:');
    let checked = 0;
    const seen = [];
    const runbooks = { build: { id: 'build', steps: [
      { id: 'make', kind: 'agent', index: '/i.md' },
      { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make' }] } };
    const agent = { run: async ({ instructions }) => { seen.push(...instructions); return { status: 'done', result: 'ok' }; } };
    const waits = { merged: () => { if (++checked === 1) throw Object.assign(new Error(conflict ? 'merge conflict on pull request 7' : 'checks failed on pull request 7: gate'), conflict ? { conflict: true } : { checksFailed: true, failedTests: [{ name: 'the kernel imports only leaves', file: 'tests/import-graph.test.mjs' }] }); return true; } };
    const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks, waits, adapters: { agent } });
    db.upsertTicket({ id: 'C-9', source: 's', job: 'build', intent: 'open' });
    for (let i = 0; i < 3 && db.ticket('C-9').stage !== 'done'; i++) { await c.tick(); await c.settle(); }
    const text = seen.join(' ');
    // A fix round on a developer machine runs at most the failing tests and the tests of the files it changes: CI runs the rest.
    assert.match(text, /Never run the full test command, a whole test folder or the whole suite: CI runs it on the push/);
    assert.doesNotMatch(text, /Then run the repository's full test command/);
    if (!conflict) { assert.match(text, /"the kernel imports only leaves" \(tests\/import-graph\.test\.mjs\)/); assert.match(text, /do not report done while one of them fails/i); }
    else assert.doesNotMatch(text, /run only the test files/);
  }
});
