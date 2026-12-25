// A pull request is tested again before its merge when main changed one of its files since its checks ran (pull requests 1070 and 1059
// both changed the same test file, each passed alone, and main failed after both merged).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

const lanes = [{ id: 'main', catchAll: true, slots: 5 }];
const turn = async c => { await c.tick(); await c.settle(); };

function setup(ids, { clash = {}, roles = {} } = {}) {
  let t = 1000;
  const db = open(':memory:', { now: () => (t += 10) });
  const prs = {}, updated = [], disarmed = [], armedCalls = [], merged = [];
  ids.forEach((id, i) => { prs[100 + i] = { state: 'open', conflicting: false, behind: false, armed: true, checks: { failing: [], pending: ['gate'], cancelled: [] }, branch: `b${i}`, head: `h${i}` }; });
  const github = {
    pr: async n => prs[n], checks: async () => ({}),
    mainClash: async n => { const c = clash[n]; if (c instanceof Error) throw c; return c ?? null; },
    updateBranch: async n => { updated.push(n); },
    disarmMerge: async n => { disarmed.push(n); prs[n].armed = false; },
    armMerge: async n => { armedCalls.push(n); prs[n].armed = true; return 'armed'; },
    mergeIfReady: async n => { merged.push(n); return 'merged'; },
  };
  const { waits } = builtins({ github });
  const code = { opened: ({ db, run, ticket }) => { db.setPr(run, 100 + ids.indexOf(ticket.id)); return 'armed'; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 5, runbooks, code, waits });
  for (const id of ids) db.upsertTicket({ id, source: 'test', job: 'ship', outcome: id, intent: 'open', repo: 'r', priority: 0, roles: roles[id] ?? [] });
  return { db, c, prs, updated, disarmed, armedCalls, merged, clash, why: id => explainer(db, layoutOf(lanes, 5, []))(db.ticket(id)), later: () => { t += 61000; },
    event: (id, type) => db.addEvent({ key: `e:${id}:${type}:${t += 1}`, source: 'github', type, ticket: id, payload: {} }) };
}

test('replay of pull requests 1070 and 1059: the second is brought up to date on the newest main, tested again, and does not merge', async () => {
  const s = setup(['A-1'], { clash: { 100: { file: 'tests/step-retry-rule.test.mjs', pr: 1070 } } });
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  assert.deepEqual(s.disarmed, [100]);
  assert.match(s.why('A-1'), /tests\/step-retry-rule\.test\.mjs/);
  assert.match(s.why('A-1'), /1070/);
  // The update ran the checks on the newest main: they fail there (clock is not defined). Nothing merges.
  delete s.clash[100];
  s.prs[100].checks = { failing: ['gate'], pending: [], cancelled: [] };
  s.later();
  await turn(s.c);
  assert.deepEqual(s.merged, []);
  assert.equal(s.prs[100].state, 'open');
  assert.notEqual(s.db.ticket('A-1').stage, 'done');
});

test('no file in common: no update, no disarm, and main having moved is no reason to wait', async () => {
  const s = setup(['A-1']);
  s.prs[100].behind = false;
  await turn(s.c);
  assert.deepEqual(s.updated, []);
  assert.deepEqual(s.disarmed, []);
});

test('an armed pull request is disarmed when main changed one of its files while its checks ran, and armed again after the update', async () => {
  const s = setup(['A-1'], { clash: { 100: { file: 'src/x.mjs', pr: 7 } } });
  await turn(s.c);
  assert.deepEqual(s.disarmed, [100]);
  assert.deepEqual(s.updated, [100]);
  assert.equal(s.prs[100].armed, false);
  delete s.clash[100];
  s.later();
  s.event('A-1', 'check.finished');
  await turn(s.c);
  assert.deepEqual(s.armedCalls, [100]);
  assert.equal(s.prs[100].armed, true);
});

test('files that cannot be read: it waits, never merges, and looks again', async () => {
  const s = setup(['A-1'], { clash: { 100: new Error('boom') } });
  s.prs[100].checks = { failing: [], pending: [], cancelled: [] };
  await turn(s.c);
  assert.deepEqual(s.merged, []);
  assert.deepEqual(s.updated, []);
  assert.deepEqual(s.disarmed, [100]);
  assert.match(s.why('A-1'), /cannot be read/);
  delete s.clash[100];
  s.later();
  await turn(s.c);
  assert.deepEqual(s.armedCalls, [], 'no timer of a minute repeats');
  for (let i = 0; i < 5; i++) s.later(); // past the named deadline of 5 minutes
  await turn(s.c);
  assert.deepEqual(s.armedCalls, [100]);
});

test('two pull requests that share a file are each brought up to date once per merge ahead of them, and both merge in the end', async () => {
  const s = setup(['A-1', 'A-2'], { clash: { 100: { file: 'f.mjs', pr: 1 }, 101: { file: 'f.mjs', pr: 1 } } });
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  assert.match(s.why('A-2'), /pull request 100/);
  // 100's checks run on the new main; nothing is shared with it any more, 101 still waits its turn
  delete s.clash[100];
  s.later();
  await turn(s.c);
  assert.deepEqual(s.updated, [100]);
  // 100 merges; main changed f.mjs in pull request 100, so 101 is brought up to date once
  s.prs[100].state = 'merged';
  s.clash[101] = { file: 'f.mjs', pr: 100 };
  s.db.addEvent({ key: 'e:merged', source: 'github', type: 'pr.merged', ticket: 'A-1', payload: {} });
  s.later();
  await turn(s.c);
  await turn(s.c);
  assert.deepEqual(s.updated, [100, 101]);
  delete s.clash[101];
  s.prs[101].state = 'merged';
  s.event('A-2', 'check.finished');
  s.later();
  await turn(s.c);
  assert.equal(s.db.ticket('A-2').stage, 'done');
  assert.deepEqual(s.updated, [100, 101]);
});

test('the pull request that repairs a red main has the turn before an older one', async () => {
  const s = setup(['A-1', 'A-2'], { roles: { 'A-2': ['main-repair'] } });
  await turn(s.c);
  s.clash[100] = { file: 'f.mjs', pr: 1 };
  s.clash[101] = { file: 'f.mjs', pr: 1 };
  s.event('A-1', 'check.finished'); s.event('A-2', 'check.finished');
  await turn(s.c);
  assert.deepEqual(s.updated, [101]);
});

import { github as realGithub, useKernel } from '../adapters/github.mjs';

// The adapter's read, on the shape GitHub's compare and pull request files answers have.
test('mainClash names the first shared file and the pull request that changed it, and leaves docs/changes/ out', async () => {
  const answer = (cmpFiles, mine) => async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pr view') && line.includes('files')) return JSON.stringify({ files: mine.map(path => ({ path })) });
    if (line.includes('pr view')) return JSON.stringify({ baseRefName: 'main', headRefOid: 'abc' });
    if (line.includes('compare/abc...main')) return JSON.stringify({ files: cmpFiles.map(filename => ({ filename })), commits: [{ sha: 's1', commit: { message: 'Other work (#1070)\n\nbody' } }, { sha: 's2', commit: { message: 'More (#1071)' } }] });
    if (line.includes('commits/s1')) return JSON.stringify({ files: [{ filename: 'tests/step-retry-rule.test.mjs' }] });
    if (line.includes('commits/s2')) return JSON.stringify({ files: [{ filename: 'src/other.mjs' }] });
    return '';
  };
  const gh = run => github({ repo: 'o/r', run });
  assert.deepEqual(await gh(answer(['tests/step-retry-rule.test.mjs', 'src/other.mjs'], ['tests/step-retry-rule.test.mjs'])).mainClash(5), { file: 'tests/step-retry-rule.test.mjs', pr: 1070 });
  assert.equal(await gh(answer(['docs/changes/a.md', 'src/other.mjs'], ['docs/changes/a.md', 'src/mine.mjs'])).mainClash(5), null);
  await assert.rejects(gh(async () => '').mainClash(5));
});
