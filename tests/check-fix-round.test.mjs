// A failed check on a build's pull request starts a fix round with the failing log in the agent's prompt, and posts no question; once
// the fix rounds run out, the engine's diagnosis acts on the cause, never a "Try again or drop it" question (owner, 2026-12-19).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { github, rateGuard, failedLogTail, MAX_LOG } from '../adapters/github.mjs';
import { local } from '../adapters/tracker/local.mjs';

// Live shape: the failed-jobs log of a pull request whose coverage check failed on changed lines no test runs
// (`gh run view <run> --log-failed`, the coverage and summary jobs, captured 2026-12-20).
const LOG = readFileSync(new URL('./fixtures/coverage-failed-log.txt', import.meta.url), 'utf8');
const NAMED = 'src/claude-leftovers.mjs: changed lines no test runs: 564,565,566,567,568,569,585';

test('the failing log of a pull request is read per failed job, its last lines, bounded and without host prefixes', async () => {
  const red = { __typename: 'CheckRun', name: 'coverage (22)', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/95' };
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pr view')) return JSON.stringify({ statusCheckRollup: [red] });
    if (line.includes('run view 5 --log-failed')) return LOG;
    return '';
  };
  const log = await github({ repo: 'o/r', run, guard: rateGuard() }).failedLog(3);
  assert.ok(calls.some(c => c.includes('run view 5 --log-failed')));
  assert.ok(log.includes(NAMED), log);
  assert.match(log, /^== coverage \(22\)$/m);
  assert.match(log, /^== ci$/m);
  assert.doesNotMatch(log, /\d{4}-\d\d-\d\dT[\d:.]+Z/, 'no host time stamps');
  assert.doesNotMatch(log, /##\[group\]|\^\[\[/, 'no group marks or colours');
  assert.ok(failedLogTail(LOG.repeat(50)).length <= MAX_LOG);
  assert.equal(failedLogTail(''), '');
  // A log that cannot be read gives no log, never a failure.
  const bad = github({ repo: 'o/r', guard: rateGuard(), run: async (cmd, args) => { const l = [cmd, ...args].join(' '); if (l.includes('rate_limit')) return '{}'; if (l.includes('pr view')) return JSON.stringify({ statusCheckRollup: [red] }); throw new Error('no log'); } });
  assert.equal(await bad.failedLog(3), '');
});

test('the merge wait puts the failing log on its checks-failed error, and a log it cannot read leaves it empty', async () => {
  const db = open(':memory:'); db.setPr('T-1#1', 9);
  const ctx = { db, run: 'T-1#1', ticket: { id: 'T-1', title: 'Do it' }, outputs: { pr: 'https://github.com/o/r/pull/9' }, step: {} };
  const view = { state: 'open', conflicting: false, behind: false, head: 'abc', checks: { failing: ['coverage (22)'], pending: [], cancelled: [] } };
  const hub = over => ({ checks: async () => ({ state: 'fail', failing: ['coverage (22)'], pending: [] }), pr: async () => view, ...over });
  await assert.rejects(builtins({ github: hub({ failedLog: async () => failedLogTail(LOG) }) }).waits['github.pr.merged'](ctx), e => e.checksFailed && e.failedLog.includes(NAMED));
  await assert.rejects(builtins({ github: hub({ failedLog: async () => { throw new Error('no log'); } }) }).waits['github.pr.merged'](ctx), e => e.checksFailed && e.failedLog === '');
});

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'merged', kind: 'wait', until: 'merged', onConflict: 'make', maxRedo: 2 }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const red = () => Object.assign(new Error('checks failed on pull request 76: coverage (22), ci'), { checksFailed: true, kind: 'checks-failed', pr: 76, head: `h${Math.random()}`, failedTests: [], failedLog: failedLogTail(LOG) });

function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1' });
  const run = 'S-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  return { db, run };
}
// Run the job until it ends or stops sending work back, as the controller's passes would.
async function drive(db, run, engine, passes = 8) {
  let res;
  for (let i = 0; i < passes; i++) {
    res = await executeRun(db, run, engine);
    if (!res.redo || !db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 })) break;
  }
  return res;
}

test('a failed check starts a fix round with the failing log in the agent prompt, and posts no question', async () => {
  const { db, run } = board();
  const prompts = [];
  let checked = 0;
  const engine = { runbooks: { build }, rules, waits: { merged: () => { if (++checked === 1) throw red(); return true; } },
    adapters: { tracker: local({ db }), agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } };
  await drive(db, run, engine);
  assert.equal(prompts.length, 2, 'the build, then one fix round');
  assert.ok(prompts[1].includes(NAMED), 'the fix round holds the failing log');
  assert.match(prompts[1], /The pull request's checks failed/);
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question');
  assert.equal(db.openQuestion('S-1'), null);
});

test('after the fix rounds run out, the diagnosis files a fix and the ticket waits on it: no "Try again or drop it" question', async () => {
  const { db, run } = board();
  let rounds = 0;
  const engine = { runbooks: { build }, rules, waits: { merged: () => { throw red(); } },
    adapters: { tracker: local({ db }), agent: { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } } } };
  await drive(db, run, engine);
  assert.equal(rounds, 3, 'the build and its two fix rounds');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  const fixes = db.tickets().filter(t => t.parent === 'FIXES');
  assert.equal(fixes.length, 1, 'one fix ticket');
  assert.match(fixes[0].title, /checks-failed/);
  assert.match(fixes[0].body, /still failed after 2 fix rounds/);
  assert.deepEqual(db.ticket('O-1').blockers, ['FIXES'], 'its outcome waits on the fix');
});
