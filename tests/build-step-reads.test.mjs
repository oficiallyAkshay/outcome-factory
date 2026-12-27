// The build steps do not ask GitHub for an answer they already have (src/one-look.mjs, src/runner.mjs mergesOnce, src/landing.mjs
// SEEN_MERGED, adapters/github.mjs pullRequestsOnly). Each test counts the calls, and the answers that must stay fresh are asked again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { github } from '../adapters/github.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { keptFacts } from '../src/kept-facts.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';

const missing = () => Object.assign(new Error('gh exited 1: gh: Not Found (HTTP 404)'), { status: 404 });
// A kernel that answers each path from `routes` (the longest part of the path first) and keeps what was asked.
function answers(routes) {
  const asked = [];
  const gh = async args => {
    if (args[0] === 'run') return 'not ok 1 - adds two';
    const path = args.find(a => a.startsWith('repos/'));
    asked.push(path);
    const k = Object.keys(routes).sort((a, b) => b.length - a.length).find(x => path.includes(x));
    if (!k) throw missing();
    const v = typeof routes[k] === 'function' ? routes[k]() : routes[k];
    if (v instanceof Error) throw v;
    return JSON.stringify(v);
  };
  return { asked, routes, gh, count: part => asked.filter(p => p.includes(part)).length };
}

function ticketRun(db) {
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Fix src/parse.mjs', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
}
const step = id => ({ id, kind: 'agent', index: 'build.md' });
const start = (db, steps, adapters) => runJob(db, { run: 'T-1#1', runbook: { id: 'build', steps }, ticket: db.ticket('T-1'), adapters });

test('the recent merges are read once for a run, also by the next process, and dropped when the run ends', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-reads-')), 'db');
  let reads = 0;
  const got = [];
  const adapters = () => ({ agent: { run: async a => { got.push(a.merges); return { status: 'done' }; } },
    github: { slug: 'o/r', recentMerges: async () => { reads++; return [{ number: 11, title: 'Change the parser' }]; } } });
  const first = open(file);
  ticketRun(first);
  await start(first, [step('make')], adapters());
  first.close();
  const db = open(file);
  await start(db, [step('make'), step('land')], adapters());
  assert.equal(reads, 1);
  assert.deepEqual(got[1], [{ number: 11, title: 'Change the parser' }]);
  assert.notEqual(db.meta('merges:T-1#1'), null);
  db.moveRun('T-1#1', ['running'], 'done');
  assert.equal(db.meta('merges:T-1#1'), null);
});

test('a read of the recent merges that fails is not kept, and other named paths are read for', async () => {
  const db = open(':memory:');
  ticketRun(db);
  let reads = 0;
  const got = [];
  const adapters = { agent: { run: async a => { got.push(a.merges); return { status: 'done' }; } },
    github: { slug: 'o/r', recentMerges: async () => { if (++reads === 1) throw new Error('boom'); return [{ number: reads, title: 'x' }]; } } };
  await start(db, [step('a')], adapters);
  await start(db, [step('a'), step('b')], adapters);
  assert.deepEqual(got, [[], [{ number: 2, title: 'x' }]]);
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Fix src/other.mjs', job: 'build' });
  await start(db, [step('a'), step('b'), step('c')], adapters);
  assert.equal(reads, 3);
});

const PR_RULE = [{ type: 'pull_request', ruleset_id: 5 }];
const rulesHub = (routes, db = open(':memory:')) => {
  const k = answers(routes);
  return { k, hub: () => github({ repo: 'o/r', base: 'main', kernel: k, facts: keptFacts(db) }) };
};

test('a base that nobody pushes to is told from its rules, read once and kept a day', async () => {
  const { k, hub } = rulesHub({ 'rules/branches/main': PR_RULE, 'rulesets/5': { bypass_actors: [] } });
  assert.equal(await hub().pullRequestsOnly(), true);
  assert.equal(await hub().pullRequestsOnly(), true);
  assert.equal(k.asked.length, 2);
});

test('the direct push check stays for a rule somebody bypasses or may bypass, and for no rule', async () => {
  for (const routes of [
    { 'rules/branches/main': PR_RULE, 'rulesets/5': { bypass_actors: [{ actor_type: 'RepositoryRole' }] } },
    { 'rules/branches/main': PR_RULE, 'rulesets/5': { id: 5 } }, // a sign-in that may not change the ruleset is not told who bypasses it
    { 'rules/branches/main': [{ type: 'non_fast_forward', ruleset_id: 5 }] },
    { 'rules/branches/main': [] },
  ]) assert.equal(await rulesHub(routes).hub().pullRequestsOnly(), false, JSON.stringify(routes));
});

test('rules that cannot be read keep the check, and the failed read is not kept', async () => {
  for (const broken of ['rules/branches/main', 'rulesets/5']) {
    const { k, hub } = rulesHub({ 'rules/branches/main': PR_RULE, 'rulesets/5': { bypass_actors: [] } });
    const good = k.routes[broken];
    k.routes[broken] = new Error('boom');
    assert.equal(await hub().pullRequestsOnly(), false);
    k.routes[broken] = good;
    assert.equal(await hub().pullRequestsOnly(), true);
  }
});

test('an agent step reads the base before and after only where somebody may push to it', async () => {
  for (const [only, reads] of [[true, 0], [false, 2], [new Error('boom'), 2]]) {
    const db = open(':memory:');
    ticketRun(db);
    let asked = 0;
    const res = await start(db, [step('make')], { agent: { run: async () => ({ status: 'done' }) },
      github: { pullRequestsOnly: async () => { if (only instanceof Error) throw only; return only; }, baseHead: async () => { asked++; return 'aaa'; } } });
    assert.equal(res.state, 'done');
    assert.equal(asked, reads, String(only));
  }
});

test('a read of the rules that does not answer holds an agent start only shortly, and the check stays', async () => {
  const db = open(':memory:');
  ticketRun(db);
  let asked = 0;
  const from = Date.now();
  const res = await start(db, [step('make')], { agent: { run: async () => ({ status: 'done' }) },
    github: { pullRequestsOnly: () => new Promise(() => {}), baseHead: async () => { asked++; return 'aaa'; } } });
  assert.equal(res.state, 'done');
  assert.equal(asked, 2);
  assert.ok(Date.now() - from < 30_000);
});

// A run that waits for pull request 7, with the real adapter over a kernel that counts.
function waiting(pull) {
  const world = { head: 'a'.repeat(40), conclusion: 'failure', ...pull };
  const k = answers({
    'pulls/7': () => ({ html_url: 'u', state: world.merged ? 'closed' : 'open', merged: !!world.merged, mergeable: true, mergeable_state: 'blocked', head: { ref: branchFor('T-1'), sha: world.head }, base: { ref: 'main' } }),
    'pulls?state=open': [],
    'rules/branches/main': [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'gate' }] } }],
    '/check-runs?': () => ({ check_runs: [{ id: 9, name: 'gate', status: 'completed', conclusion: world.conclusion, details_url: 'https://github.com/o/r/actions/runs/3/job/9' }] }),
    'commits/main/check-runs?': { check_runs: [] },
    '/status?': [],
    'actions/runs?head_sha': { workflow_runs: [] },
    'check-runs/9/annotations': [],
    'git/ref/heads/': () => { throw missing(); },
  });
  const db = open(':memory:');
  ticketRun(db);
  db.setPr('T-1#1', 7);
  const hub = github({ repo: 'o/r', base: 'main', kernel: k, facts: keptFacts(db), run: async () => { throw Object.assign(new Error('no branch here'), { code: 128 }); } });
  const { code, waits } = builtins({ github: hub, agent: {} });
  const ctx = () => ({ db, run: 'T-1#1', ticket: db.ticket('T-1'), outputs: {}, step: { id: 'merged' } });
  return { k, world, db, unlanded: () => code['github.unlanded'](ctx()), check: () => waits['github.pr.merged'](ctx()) };
}

test('one look at a failed check asks for the pull request and its checks once, and the next look asks again', async () => {
  const w = waiting();
  await assert.rejects(w.check(), e => e.kind === 'checks-failed' && e.head === w.world.head);
  const head = w.world.head;
  for (const part of ['pulls/7', `commits/${head}/check-runs`, `commits/${head}/status`, 'commits/main/check-runs', `actions/runs?head_sha=${head}`, 'check-runs/9/annotations'])
    assert.equal(w.k.count(part), 1, part);
  w.world.head = 'b'.repeat(40);
  await assert.rejects(w.check(), e => e.head === w.world.head);
  assert.equal(w.k.count('pulls/7'), 2);
  assert.equal(w.k.count(`commits/${w.world.head}/check-runs`), 1);
});

test('a read that fails in a look is not kept for the next one', async () => {
  const w = waiting(), good = w.k.routes['/check-runs?'];
  w.k.routes['/check-runs?'] = new Error('boom');
  await assert.rejects(w.check(), /boom/);
  w.k.routes['/check-runs?'] = good;
  await assert.rejects(w.check(), e => e.kind === 'checks-failed');
});

test('a pull request the run saw merged is not read again by its merge check', async () => {
  const w = waiting({ merged: true, conclusion: 'success' });
  assert.equal(await w.unlanded(), false);
  assert.equal(await w.check(), 'https://github.com/o/r/pull/7');
  assert.equal(w.k.count('pulls/7'), 1);
  w.db.moveRun('T-1#1', ['running'], 'done');
  assert.equal(w.db.meta('seenmerged:T-1#1'), null);
});

test('an open pull request is read at each new look', async () => {
  const w = waiting();
  assert.equal(await w.unlanded(), true);
  w.world.merged = true;
  assert.equal(await w.unlanded(), false);
});
