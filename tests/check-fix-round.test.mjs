// A failed check on a build's pull request starts a fix round with the failing log in the agent's prompt, and posts no question; once
// the fix rounds run out, the engine's diagnosis acts on the cause, never a "Try again or drop it" question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { github as realGithub, failedLogTail, failedTestsIn, MAX_LOG, useKernel } from '../adapters/github.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { LAND } from '../src/landing.mjs';
import { createKernel } from '../src/github-kernel.mjs';
import { viaPrView } from './fixtures/gh-rest.mjs';

useKernel(createKernel);
// The fakes here are written in the words of `gh pr view`: the adapter reads over REST.
const github = opts => realGithub({ ...opts, ...(opts.run && { run: viaPrView(opts.run) }) });

// Live shape: the failed-jobs log of a pull request whose coverage check failed on changed lines no test runs
// (`gh run view <run> --log-failed`, the coverage and summary jobs, captured 2026-12-20).
const LOG = readFileSync(new URL('./fixtures/coverage-failed-log.txt', import.meta.url), 'utf8');
const NAMED = 'src/claude-leftovers.mjs: changed lines no test runs: 564,565,566,567,568,569,585';

// The branch a read of open pull requests by head asked for, as GitHub gives it back.
const asked = line => ({ ref: decodeURIComponent(/head=[^:]*:([^&]+)/.exec(line)[1]) });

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
  const log = await github({ repo: 'o/r', run }).failedLog(3);
  assert.ok(calls.some(c => c.includes('run view 5 --log-failed')));
  assert.ok(log.includes(NAMED), log);
  assert.match(log, /^== coverage \(22\)$/m);
  assert.match(log, /^== ci$/m);
  assert.doesNotMatch(log, /\d{4}-\d\d-\d\dT[\d:.]+Z/, 'no host time stamps');
  assert.doesNotMatch(log, /##\[group\]|\^\[\[/, 'no group marks or colours');
  assert.ok(failedLogTail(LOG.repeat(50)).length <= MAX_LOG);
  assert.equal(failedLogTail(''), '');
  // A log that cannot be read gives no log, never a failure.
  const bad = github({ repo: 'o/r', run: async (cmd, args) => { const l = [cmd, ...args].join(' '); if (l.includes('rate_limit')) return '{}'; if (l.includes('pr view')) return JSON.stringify({ statusCheckRollup: [red] }); if (args[0] === 'api') return ''; throw new Error('no log'); } });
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
const shipped = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'landed', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const red = () => Object.assign(new Error('checks failed on pull request 76: coverage (22), ci'), { checksFailed: true, kind: 'checks-failed', pr: 76, head: `h${Math.random()}`, failedTests: [], failedLog: failedLogTail(LOG) });

function board(job = build) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1' });
  const run = 'S-1#1';
  assert.ok(db.startRun({ id: run, ticket: 'S-1', job: 'build', runbook: bundleOf({ build: job }, 'build') }));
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

// One red pull request of the run, read by the real check of the landing; `turns` counts the agent's rounds.
function landing({ log = failedLogTail(LOG), green = () => false, agent = () => {} } = {}) {
  const { db, run } = board(shipped);
  const prompts = [];
  const pr = () => ({ state: green(prompts.length) ? 'merged' : 'open', conflicting: false, head: `h${prompts.length}`, branch: 'of/S-1', checks: { failing: green(prompts.length) ? [] : ['coverage (22)'], pending: [], cancelled: [] } });
  const hub = { slug: 'o/r', findPr: async () => (green(prompts.length) ? null : { number: 76 }), pr: async () => pr(), checks: async () => ({}), changed: async () => true,
    failedTests: async () => [], failedLog: async () => log };
  const adapters = { tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); agent(prompts.length); return { status: 'done', result: 'ok' }; } } };
  const { waits, code } = builtins(adapters);
  db.setPr(run, 76);
  return { db, run, prompts, engine: { runbooks: { build: shipped }, rules, waits, code, adapters } };
}

test('a failed check starts a fix round with the failing log in the agent prompt, and posts no question', async () => {
  const { db, run, prompts, engine } = landing({ green: n => n > 1 });
  const res = await drive(db, run, engine);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(prompts.length, 2, 'the build, then one fix round');
  assert.ok(prompts[1].includes(NAMED), 'the fix round holds the failing log');
  assert.match(prompts[1], /The checks of pull request 76 failed/);
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question');
  assert.equal(db.openQuestion('S-1'), null);
});

test('a check the public scan refused sends the build to make one clean commit, since a commit on top never clears it', async () => {
  const { db, run, prompts, engine } = landing({ log: 'pack\nspillproof ci: refused: hostname x10', green: n => n > 1 });
  await drive(db, run, engine);
  assert.match(prompts[1], /make the branch one commit of the same tree/);
  assert.match(prompts[1], /git push --force-with-lease/);
  // The squash needs a force push, which a job on another machine refuses: the round stays here, so the build never joins the old head back.
  assert.equal(db.entries('S-1', 'instruction').find(x => x.key.startsWith('redo:')).body.rewrites, true);
  const plain = landing({ green: n => n > 1 });
  await drive(plain.db, plain.run, plain.engine);
  assert.doesNotMatch(plain.prompts[1], /one commit of the same tree/);
  assert.match(plain.prompts[1], /together with the newest main.*merge origin\/main/s, 'CI tests the branch merged with main, so the round starts from that tree');
  assert.equal(plain.db.entries('S-1', 'instruction').find(x => x.key.startsWith('redo:')).body.rewrites, undefined);
});

test('a check that failed on formatter diffs tells the build to run the formatter and commit its output', async () => {
  // Live shape: the ci log of a Rust repository whose `cargo fmt --check` step failed (run OSS-5949#1798199701481-55, paths made up).
  const log = '== ci\ncargo fmt --check\nDiff in pkg/rust/src/owners/mod.rs:122:\n-pub fn fold(\n+pub fn fold(asks: &[&Ask], item: &Item) -> Result<Answer, OwnerError> {\n##[error]Process completed with exit code 1.';
  const fmt = landing({ log, green: n => n > 1 });
  await drive(fmt.db, fmt.run, fmt.engine);
  assert.match(fmt.prompts[1], /run the formatter of that language over the whole project \(cargo fmt, gofmt, prettier\)/);
  assert.match(fmt.prompts[1], /Diff in pkg/);
  const plain = landing({ green: n => n > 1 });
  await drive(plain.db, plain.run, plain.engine);
  assert.doesNotMatch(plain.prompts[1], /run the formatter of that language/);
});

test('after the fix rounds run out, the diagnosis files a fix and the ticket waits on it: no "Try again or drop it" question', async () => {
  const { db, run, prompts, engine } = landing();
  await drive(db, run, engine);
  assert.equal(prompts.length, 3, 'the build and its two fix rounds');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  const fixes = db.tickets().filter(t => t.parent === 'O-1' && /^Fix the engine fault/.test(t.title));
  assert.equal(fixes.length, 1, 'one fix ticket, under the outcome of the ticket that broke');
  assert.match(fixes[0].title, /checks-failed/);
  assert.match(fixes[0].body, /still failed after 2 fix rounds/);
  assert.deepEqual(db.ticket('S-1').blockers, [fixes[0].id], 'the ticket waits on the fix with a plain link');
  assert.deepEqual(db.ticket('O-1').blockers ?? [], [], 'no outcome link');
});

// The agent writes the pull request's body now: a round for a gate that refused the note says to update the open one.
test('a fix round for a refused note tells the agent to update the open pull request, so the new note reaches it', async () => {
  const { db, run, prompts, engine } = landing({ log: '== gate\nThe note breaks the plain-writing guide. Rule 2, short sentences', green: n => n > 1 });
  const res = await drive(db, run, engine);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.match(prompts[1], /Rule 2, short sentences/, "the fix round holds the gate's words");
  assert.match(prompts[1], /update the open one of this branch with `gh pr edit`/);
  assert.match(prompts[1], /`Title:`, `Note:` and `Picture:`/);
});

// The installed engine holds only the package's files: a script that src/ imports (the note check above) ships with it.
test('every script the engine imports, and each script those import, is in the package', async () => {
  const { readdirSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const importsOf = (text, prefix) => [...text.matchAll(new RegExp(`from '${prefix.replace(/[./]/g, '\\$&')}([\\w-]+\\.mjs)'`, 'g'))].map(m => `scripts/${m[1]}`);
  const todo = readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs'))
    .flatMap(f => importsOf(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'), '../scripts/'));
  assert.ok(todo.includes('scripts/pr-kind.mjs'));
  const seen = new Set();
  while (todo.length) {
    const s = todo.pop();
    if (seen.has(s)) continue;
    seen.add(s);
    todo.push(...importsOf(readFileSync(new URL(`../${s}`, import.meta.url), 'utf8'), './'));
  }
  for (const s of seen) assert.ok(pkg.files.includes(s), `${s} is not in the package files`);
});

// Replay of a live run: a fix build in another repository whose pull request kept one failing check, a README check that
// failed on main too (no change of the branch touches the README). Each fix round was sent its log, the build rightly left the
// README alone, the rounds ran out and the engine filed itself a fix. A failing check whose newest run on the base branch's
// head failed too is not the branch's fault: it starts no fix round and does not hold the merge.
// Live shape: the check rollup and base branch of that pull request (`gh pr view --json statusCheckRollup,baseRefName`) and the
// check runs of main's head (`gh api repos/<repo>/commits/main/check-runs`), names and states only, captured 2026-12-22.
test('a check that fails on main too is not read as a red check of the branch', async () => {
  const ok = (name, conclusion = 'SUCCESS') => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion });
  const rollup = [ok('readmerlin', 'FAILURE'), ok('auto-merge', 'SKIPPED'), ...['checks', 'analyze (python)', 'consumers', 'dependency-review', 'audit',
    'analyze (actions)', 'scans', 'test (3.11)', 'test (3.12)', 'test (3.14)', 'ci', 'CodeQL'].map(n => ok(n)), { __typename: 'StatusContext', context: 'public-scan', state: 'SUCCESS' }];
  const onMain = [['ci', 'success'], ['checks', 'success'], ['test (3.12)', 'success'], ['audit', 'failure'], ['analyze (python)', null, 'in_progress'],
    ['readmerlin', 'failure'], ['analyze', 'success']].map(([name, conclusion, status = 'completed'], i) => ({ id: 100 - i, name, status, conclusion }));
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify([{ number: 94, html_url: 'https://github.com/o/r/pull/94', body: '', head: asked(line) }]);
    if (line.includes('commits/main/check-runs')) return JSON.stringify({ check_runs: onMain });
    if (line.includes('compare/abc...main')) return JSON.stringify({ files: [], commits: [] });
    if (line.startsWith('gh pr view 94 --json files')) return JSON.stringify({ files: [{ path: 'a.mjs' }] });
    if (line.startsWith('gh pr view 94')) return JSON.stringify({ state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', statusCheckRollup: rollup,
      headRefName: 'of/S-1', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, changedFiles: 1, title: 't' });
    return '';
  };
  const hub = github({ repo: 'o/r', run: gh });
  assert.deepEqual((await hub.pr(94)).checks.failing, [], 'the README check, red on main too, is not counted');
  const { db, run } = board();
  db.setPr(run, 94);
  const ctx = { db, run, ticket: db.ticket('S-1'), outputs: {}, step: {} };
  await assert.rejects(builtins({ github: hub }).waits['github.pr.merged'](ctx), e => e.landing === 'green' && !e.checksFailed && /no check of it failed/.test(e.sendBack));
});

test('a failing check counts when main is green, still running or holds no run of it', async () => {
  const view = main => {
    const gh = async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
      if (line.includes('commits/main/check-runs')) return JSON.stringify({ check_runs: main });
      if (line.startsWith('gh pr view')) return JSON.stringify({ state: 'OPEN', baseRefName: 'main', statusCheckRollup: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }] });
      return '';
    };
    return github({ repo: 'o/r', run: gh });
  };
  for (const [name, main] of [['green on main', [{ id: 1, name: 'lint', status: 'completed', conclusion: 'success' }]],
    ['running on main', [{ id: 1, name: 'lint', status: 'in_progress', conclusion: null }]],
    ['no run on main', [{ id: 1, name: 'other', status: 'completed', conclusion: 'failure' }]],
    ['an older red run, a newer green one', [{ id: 1, name: 'lint', status: 'completed', conclusion: 'failure' }, { id: 2, name: 'lint', status: 'completed', conclusion: 'success' }]]]) {
    assert.deepEqual((await view(main).pr(3)).checks.failing, ['lint'], name);
    assert.deepEqual((await view(main).checks(3)).failing, ['lint'], name);
  }
  assert.deepEqual((await view([{ id: 2, name: 'lint', status: 'completed', conclusion: 'failure' }, { id: 1, name: 'lint', status: 'completed', conclusion: 'success' }]).checks(3)).failing, [], 'newest run on main red');
});

// Replay of the stuck landing of a pull request whose `gate` failed only because its jobs were cancelled, while the newest `gate` run on
// main was cancelled too (each push to main cancels the run before it). A cancelled run on main says nothing of main: the failure stays
// the branch's, so the agent is told of a failed check and not "open and not merged" again and again.
test('a check cancelled on main is no proof that main is red', async () => {
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('commits/main/check-runs')) return JSON.stringify({ check_runs: [{ id: 1, name: 'gate', status: 'completed', conclusion: 'cancelled' }] });
    if (line.startsWith('gh pr view')) return JSON.stringify({ state: 'OPEN', baseRefName: 'main', statusCheckRollup: [{ __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE' }] });
    return '';
  };
  const hub = github({ repo: 'o/r', run: gh });
  const checks = (await hub.pr(3)).checks;
  assert.deepEqual(checks.failing, ['gate']);
  assert.equal(checks.onMain, undefined);
});

// The failing log of a run that holds several failed jobs keeps every job's own last lines: a long job never crowds the others out
// (a pull request whose `gate` failed for its `note` job, behind a long test job, was sent its fix rounds without that job's line).
test('the failing log gives each failed job its share, so a long job never crowds out the others', () => {
  const row = (job, text) => `${job}\tstep\t2026-12-19T21:22:00.2062437Z ${text}`;
  const long = Array.from({ length: 200 }, (_, i) => row('test (ubuntu-latest, 22)', `ℹ ${'x'.repeat(200)} line ${i}`));
  const log = [row('note', 'Error: the note picture is missing from the branch'), ...long, row('gate', 'gate failed: note=failure')].join('\n');
  const tail = failedLogTail(log);
  assert.ok(tail.length <= MAX_LOG);
  assert.match(tail, /^== note$/m);
  assert.ok(tail.includes('the note picture is missing'), tail);
  assert.ok(tail.includes('gate failed: note=failure'), tail);
  assert.ok(tail.includes('line 199'), 'the long job keeps its last line');
});

test('a build that names no kind is told to name one, and its merge is recorded as a fix', async () => {
  const { db, run, prompts, engine } = landing({ green: n => n > 0 });
  const res = await drive(db, run, engine);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(prompts.length, 1, 'no fix round');
  assert.equal(db.meta(`kind:${run}`), 'fix', 'the outcome review reads this kind');
  assert.match(LAND({ branch: 'of/S-1' }), /`Kind: fix` or `Kind: feature`/);
});

// Replay of a live run: a build's two fix rounds ended with the same red checks. The linter's rule and file sat far above the last
// 40 lines of its job, and a test shard ended with a pass summary after its one failure, so each round read only the diff and the
// summary and could not name the cause. The log now keeps the first error lines the tail leaves out.
test('the failing log keeps the cause lines above the tail of a long job', () => {
  const row = (job, text) => `${job}\tstep\t2026-12-23T07:40:00.0000000Z ${text}`;
  const lint = [row('Quick Checks', 'src/server.mjs:1:1 assist/source/organizeImports ━━━━━━━━'), row('Quick Checks', '  × The imports and exports are not sorted.'), ...Array.from({ length: 80 }, (_, i) => row('Quick Checks', `     ${i} │ - import { a${i} } from "./a${i}.mjs";`)), row('Quick Checks', '##[error]Process completed with exit code 1.')];
  const shard = [row('Shard (6)', 'FAIL  [splitwise] queued-expense-keeps-a-finalize-error'), ...Array.from({ length: 60 }, (_, i) => row('Shard (6)', `PASS  [text] case-${i}`)), row('Shard (6)', 'driver exit 1; instrumented suites exit 0')];
  const tail = failedLogTail([...lint, ...shard].join('\n'));
  assert.ok(tail.length <= MAX_LOG);
  assert.ok(tail.includes('assist/source/organizeImports'), tail);
  assert.ok(tail.includes('The imports and exports are not sorted'), tail);
  assert.ok(tail.includes('FAIL  [splitwise] queued-expense-keeps-a-finalize-error'), tail);
  assert.ok(tail.includes('driver exit 1'), 'the last lines stay');
  // A short job is not changed: no lead, no marker.
  assert.doesNotMatch(failedLogTail(row('note', 'Error: missing')), /\.\.\./);
});

// Replay of a live run: a build's ci job ran past its 15 minute limit. The host stopped it, so `--log-failed` gave nothing and the
// fix round went out with no log; the rounds ran out and the engine filed itself a fix. The annotation of the job is now the log.
test('a job stopped at its time limit has no log: its annotation and a hang hint go to the fix round', async () => {
  const red = { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/95' };
  const notes = [{ message: 'The job has exceeded the maximum execution time of 15m0s' }, { message: 'The operation was canceled.' }];
  const mk = (notesOf) => github({ repo: 'o/r', run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pr view')) return JSON.stringify({ statusCheckRollup: [red] });
    if (line.includes('--log-failed')) return '';
    if (line.includes('check-runs/95/annotations')) return notesOf();
    return '';
  } });
  const log = await mk(() => JSON.stringify(notes)).failedLog(3);
  assert.match(log, /^== ci$/m);
  assert.match(log, /exceeded the maximum execution time of 15m0s/);
  assert.match(log, /never ends/);
  // An annotation that cannot be read, or that names no time limit, leaves the log empty as before.
  assert.equal(await mk(() => { throw new Error('no notes'); }).failedLog(3), '');
  assert.equal(await mk(() => JSON.stringify([{ message: 'Process completed with exit code 1.' }])).failedLog(3), '');
});

// Replay of the stopped run: the gate failed with no step log, so each fix round went out with "log not read" and the build never learned the cause.
test('a failed check with no step log gives its own annotation words to the fix round', async () => {
  const red = { __typename: 'CheckRun', name: 'gate', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/5/job/95' };
  const notes = [{ message: 'Process completed with exit code 1.' }, { message: 'gate: the pull request body has no Kind: line' }];
  const g = github({ repo: 'o/r', run: async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pr view')) return JSON.stringify({ statusCheckRollup: [red] });
    if (line.includes('--log-failed')) return '';
    if (line.includes('check-runs/95/annotations')) return JSON.stringify(notes);
    return '';
  } });
  const log = await g.failedLog(3);
  assert.match(log, /^== gate$/m);
  assert.match(log, /has no Kind: line/);
  assert.doesNotMatch(log, /exit code 1/);
  assert.doesNotMatch(log, /never ends/);
});

// The pack check says what kind it refused and how often, never which line: the round is told how to find the lines (a repeating alarm).
test('a pack refusal with a count and no line gets a hint to find the lines', () => {
  const log = 'pack\tRun\t2026-12-24T02:34:40.7162969Z spillproof ci: refused: hostname x10\npack\tRun\t2026-12-24T02:34:40.7205377Z ##[error]Process completed with exit code 1.';
  const out = failedLogTail(log);
  assert.match(out, /refused: hostname x10/);
  assert.match(out, /git diff origin\/main\.\.\.HEAD/);
  assert.doesNotMatch(failedLogTail('pack\tRun\tplain failure'), /git diff origin/);
});

// Replay of a run whose pull request failed `cargo test` on a function that no longer exists: a compile error names no test, so the
// round is told to merge main and build the tests before it reports done.
test('a compile error in the failing log gets a hint to merge main and build the tests', () => {
  const log = ['ci\tTest\t2026-12-25T10:00:00.1Z error[E0425]: cannot find function `run_reported` in this scope', 'ci\tTest\t2026-12-25T10:00:00.2Z error: could not compile `demo` (lib test) due to 1 previous error', 'ci\tTest\t2026-12-25T10:00:00.3Z ##[error]Process completed with exit code 101.'].join('\n');
  const out = failedLogTail(log);
  assert.match(out, /cannot find function `run_reported`/);
  assert.match(out, /Merge origin\/main first/);
  assert.match(out, /cargo test --no-run/);
  assert.doesNotMatch(failedLogTail('ci\tTest\t2026-12-25T10:00:00Z not ok 1 - plain'), /does not compile/);
});

test('a linter summary line in a failed log is no failed test, so the fix round is not told to run a test that does not exist', () => {
  const log = ['lint\tRun\tx eslint...Failed', 'lint\tRun\t✖ 1 problem (1 error, 0 warnings)', 'lint\tRun\t  1 error and 0 warnings potentially fixable with the `--fix` option.', 'lint\tRun\t✖ 3 problems (3 errors, 0 warnings)'].join('\n');
  assert.deepEqual(failedTestsIn(log), []);
  assert.deepEqual(failedTestsIn('✖ real test name (1.2ms)').map(t => t.name), ['real test name']);
});

// Replay of a stopped run (checks-failed, 2 fix rounds): passing tests printed "Error: ... cannot be opened" on stderr before the failing
// tests, and those lines filled the room for cause lines, so the round got no failing test line.
test('a passing test that prints an Error line does not crowd out a failing test line in the log tail', () => {
  const noise = Array.from({ length: 12 }, (_, i) => `test\tRun\tError: the work database /tmp/x/of-outside-${i} cannot be opened (unable to open database file); no snapshot exists`);
  const fails = ['✖ plan() over 10,000 tickets does not read the database once per ticket (12ms)', '✖ every alarm raise names a family the table lists (3ms)'].map(l => `test\tRun\t${l}`);
  const tail = Array.from({ length: 60 }, (_, i) => `test\tRun\tok line ${i}`);
  const out = failedLogTail([...noise, ...fails, ...tail, 'test\tRun\t##[error]Process completed with exit code 1.'].join('\n'));
  assert.match(out, /✖ plan\(\) over 10,000 tickets/);
  assert.match(out, /✖ every alarm raise/);
});

test('a file that failed first and passed on the second try of its job is no failed test; another job keeps its lines', () => {
  const at = '2026-12-28T07:00:00.0000000Z ', job = (j, ...lines) => lines.map(l => `${j}\trun\t${at}${l}`);
  const log = [...job('test 1', '✖ comes and goes (3ms)', '✖ is broken (3ms)', 'tests: second try of 2 failed files: tests/a.test.mjs, tests/b.test.mjs', '✔ comes and goes (3ms)', '✖ is broken (3ms)'),
    ...job('test 2', '✖ fails elsewhere (3ms)')].join('\n');
  assert.deepEqual(failedTestsIn(log).map(t => t.name), ['is broken', 'fails elsewhere']);
  assert.doesNotMatch(failedLogTail(log), /✖ comes and goes/);
  const one = log.split('\n').slice(0, 5).map(l => l.split('\t')[2]).join('\n'); // the log of one job, as the search reads it
  assert.deepEqual(failedTestsIn(one).map(t => t.name), ['is broken']);
});
