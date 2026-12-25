// A failed check on a build's pull request starts a fix round with the failing log in the agent's prompt, and posts no question; once
// the fix rounds run out, the engine's diagnosis acts on the cause, never a "Try again or drop it" question (owner, 2026-12-19).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { github as realGithub, failedLogTail, failedTestsIn, MAX_LOG, useKernel } from '../adapters/github.mjs';
import { local } from '../adapters/tracker/local.mjs';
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

test('a check the public scan refused sends the build to make one clean commit, since a commit on top never clears it', async () => {
  const { db, run } = board();
  const prompts = [];
  let checked = 0;
  const scan = () => Object.assign(red(), { failedLog: 'pack\nspillproof ci: refused: hostname x10' });
  const engine = { runbooks: { build }, rules, waits: { merged: () => { if (++checked === 1) throw scan(); return true; } },
    adapters: { tracker: local({ db }), agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } };
  await drive(db, run, engine);
  assert.match(prompts[1], /make the branch one commit of the same tree/);
  assert.match(prompts[1], /git push --force-with-lease/);
  // The squash needs a force push, which a job on another machine refuses: the round stays here, so the build never joins the old head back.
  assert.equal(db.entries('S-1', 'instruction').find(x => x.key.startsWith('redo:')).body.rewrites, true);
  const plain = [];
  const e2 = { ...engine, waits: { merged: (() => { let n = 0; return () => { if (++n === 1) throw red(); return true; }; })() }, adapters: { ...engine.adapters, agent: { run: async ({ instructions }) => { plain.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } };
  const b2 = board();
  await drive(b2.db, b2.run, e2);
  assert.doesNotMatch(plain[1], /one commit of the same tree/);
  assert.match(plain[1], /together with the newest main.*merge origin\/main into this branch/s, 'CI tests the branch merged with main, so the round starts from that tree');
  assert.equal(b2.db.entries('S-1', 'instruction').find(x => x.key.startsWith('redo:')).body.rewrites, undefined);
});

test('a check that failed on formatter diffs tells the build to run the formatter and commit its output', async () => {
  const { db, run } = board();
  const prompts = [];
  let checked = 0;
  // Live shape: the ci log of a Rust repository whose `cargo fmt --check` step failed (run OSS-5949#1798199701481-55, paths made up).
  const fmt = () => Object.assign(red(), { failedLog: '== ci\ncargo fmt --check\nDiff in pkg/rust/src/owners/mod.rs:122:\n-pub fn fold(\n+pub fn fold(asks: &[&Ask], item: &Item) -> Result<Answer, OwnerError> {\n##[error]Process completed with exit code 1.' });
  const engine = { runbooks: { build }, rules, waits: { merged: () => { if (++checked === 1) throw fmt(); return true; } },
    adapters: { tracker: local({ db }), agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } };
  await drive(db, run, engine);
  assert.match(prompts[1], /run the formatter of that language over the whole project \(cargo fmt, gofmt, prettier\)/);
  assert.match(prompts[1], /Diff in pkg/);
  const b2 = board(), plain = [];
  let n = 0;
  await drive(b2.db, b2.run, { ...engine, waits: { merged: () => { if (++n === 1) throw red(); return true; } }, adapters: { ...engine.adapters, agent: { run: async ({ instructions }) => { plain.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } });
  assert.doesNotMatch(plain[1], /run the formatter/);
});

test('after the fix rounds run out, the diagnosis files a fix and the ticket waits on it: no "Try again or drop it" question', async () => {
  const { db, run } = board();
  let rounds = 0;
  const engine = { runbooks: { build }, rules, waits: { merged: () => { throw red(); } },
    adapters: { tracker: local({ db }), agent: { run: async () => { rounds++; return { status: 'done', result: 'ok' }; } } } };
  await drive(db, run, engine);
  assert.equal(rounds, 3, 'the build and its two fix rounds');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  const fixes = db.tickets().filter(t => t.parent === 'O-1' && /^Fix the engine fault/.test(t.title));
  assert.equal(fixes.length, 1, 'one fix ticket, under the outcome of the ticket that broke');
  assert.match(fixes[0].title, /checks-failed/);
  assert.match(fixes[0].body, /still failed after 2 fix rounds/);
  assert.deepEqual(db.ticket('S-1').blockers, [fixes[0].id], 'the ticket waits on the fix with a plain link');
  assert.deepEqual(db.ticket('O-1').blockers ?? [], [], 'no outcome link');
});

// Replay of a live run: a feature build whose gate failed on its note (29 words; the most is 25). Its fix round wrote a
// 14-word note, but the open pull request kept the first body, so the gate read the old note after each fix round, the
// rounds ran out and the engine filed itself a fix. The open pull request now takes each round's body, and the engine now
// sends a note the gate refuses back to the build before any pull request takes it, so this note never reaches one.
test('a fix round that rewrites the note reaches the open pull request, so its gate passes: no fault and no question', async () => {
  const { builtins } = await import('../src/steps.mjs');
  const { noteFaults } = await import('../scripts/plain-note.mjs');
  const pr = { body: null, edits: 0 };
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify(pr.body == null ? [] : [{ number: 243, html_url: 'https://github.com/o/r/pull/243', body: pr.body, head: asked(line) }]);
    if (line.startsWith('gh pr create')) { pr.body = args[args.indexOf('--body') + 1]; return 'https://github.com/o/r/pull/243'; }
    if (line.startsWith('gh pr edit 243')) { pr.body = args[args.indexOf('--body') + 1]; pr.edits++; return ''; }
    return '';
  };
  // The gate as it ran: it reads the note from the pull request's body, never from the branch.
  const gate = () => noteFaults(/^Note: (.*)$/m.exec(pr.body)?.[1] ?? '', []);
  const hub = { ...github({ repo: 'o/r', run: gh }),
    pr: async () => ({ state: gate().length ? 'open' : 'merged', conflicting: false, behind: false, head: `h${pr.edits}`,
      checks: { failing: gate().length ? ['gate'] : [], pending: [], cancelled: [] } }),
    rerunFailed: undefined, // these tests are about the fix round's body: the first-failure rerun has its own test
    checks: async () => ({}), failedTests: async () => [], failedLog: async () => `== gate\nThe note breaks the plain-writing guide. ${gate().join(' ')}` };
  const { code, waits } = builtins({ github: hub });
  const live = { status: 'done', result: 'built', prKind: 'feature', title: 'See what your stream holds up', picture: '.github/notes/stream-blocks-out.svg',
    note: "A work stream now shows which outcomes in other streams wait on its work, on the card that holds them up and as a count in the stream's header.",
    steps: [{ target: '.wsdd', text: 'Pick a work stream.' }] };
  const fixed = { ...live, note: 'A work stream now shows which outcomes in other streams wait on its work.' };
  const results = [live, fixed];
  const prompts = [];
  const flow = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'pr', kind: 'code', run: 'github.pr.open', with: { checkSteps: false } },
    { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  const { db, run } = board(flow);
  const engine = { runbooks: { build: flow }, rules, code, waits,
    adapters: { tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return results[Math.min(prompts.length, results.length) - 1]; } } } };
  const res = await drive(db, run, engine);
  assert.equal(prompts.length, 2, 'the build, then one fix round');
  assert.match(prompts[1], /Rule 2, short sentences/, 'the fix round holds the gate\'s words');
  assert.equal(pr.edits, 0, 'the 29-word note never reached a pull request: the first one opened holds the fixed note');
  assert.match(pr.body, /^Note: A work stream now shows which outcomes in other streams wait on its work\.$/m);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES').length, 0, 'no engine fix filed');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
});

// Replay of a live run (pull request 251): the gate failed twice on walkthrough steps that mark no control of the app, which
// spent both fix rounds; then a round that settled a conflict with main wrote its note again, at 26 words (the most is 25).
// The pull request took that note and its gate failed with no fix round left, so the engine filed itself a fix. The engine
// now checks a feature's note with the gate's own rules before it opens or updates the pull request, and sends a note that
// breaks them back to the build at once: no CI run and no fix round spent.
test('a fix round that writes a note the gate refuses goes back to the build before the pull request takes it: no fault and no question', async () => {
  const { noteGap } = await import('../scripts/pr-kind.mjs');
  const CONTROLS = ['.gt', '.oc-card'];
  const pr = { body: null, opened: [], conflictAt: 2 };
  let round = 0;
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify(pr.body == null ? [] : [{ number: 251, html_url: 'https://github.com/o/r/pull/251', body: pr.body, head: asked(line) }]);
    if (line.startsWith('gh pr create') || line.startsWith('gh pr edit 251')) { pr.body = args[args.indexOf('--body') + 1]; pr.opened.push(pr.body); return 'https://github.com/o/r/pull/251'; }
    return '';
  };
  // The gate as it ran: the plain-writing rules and the shape of the note, then each step's control in the app.
  const gate = () => {
    const gap = noteGap(pr.body);
    if (gap) return gap;
    const steps = JSON.parse(/^Steps: (.*)$/m.exec(pr.body)?.[1] ?? '[]');
    return steps.filter(s => !CONTROLS.includes(s.target)).map(s => `the step "${s.text}" marks "${s.target}", which is no control of the app`).join('\n');
  };
  const hub = { ...github({ repo: 'o/r', run: gh }),
    pr: async () => {
      const conflicting = round === pr.conflictAt && !pr.settled;
      const red = !conflicting && !!gate();
      return { state: conflicting || red ? 'open' : 'merged', conflicting, behind: false, head: `h${round}`, checks: { failing: red ? ['gate'] : [], pending: [], cancelled: [] } };
    },
    rerunFailed: undefined, // these tests are about the fix round's body: the first-failure rerun has its own test
    checks: async () => ({}), failedTests: async () => [], failedLog: async () => `== gate\n${gate()}` };
  const { code, waits } = builtins({ github: hub });
  const base = { status: 'done', prKind: 'feature', title: 'See what a stream holds up', picture: '.github/notes/stream-blocks-out.svg' };
  const badSteps = [{ target: '.gbo', text: 'This stream holds up outcomes in other streams. The line counts them.' }, { target: '.oc-bo', text: "The card names each outcome it holds up and that outcome's stream." }];
  const goodSteps = [{ target: '.gt', text: "The stream's header counts the outcomes in other streams that wait on its work." }, { target: '.oc-card', text: 'The blocking card names each waiting outcome and its stream.' }];
  const first = "A work stream's header and cards now show the outcomes in other streams that wait on its work, each named with its stream.";
  const results = [
    { ...base, result: 'built', note: first, steps: badSteps },
    { ...base, result: 'fix round 1', note: first, steps: badSteps },
    { ...base, result: 'fix round 2', note: first, steps: goodSteps },
    // The conflict round, as the run record holds it: a new note of 26 words.
    { ...base, result: 'rebased', note: "A work stream now shows which outcomes in other streams wait on its work, on the blocking card and as a count in the stream's header.", steps: goodSteps },
    { ...base, result: 'note shortened', note: 'A work stream now shows which outcomes in other streams wait on its work.', steps: goodSteps },
  ];
  const prompts = [];
  const flow = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'pr', kind: 'code', run: 'github.pr.open', with: { checkSteps: false } },
    { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  const { db, run } = board(flow);
  const engine = { runbooks: { build: flow }, rules, code, waits,
    adapters: { tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => {
      prompts.push(instructions.join('\n'));
      round = prompts.length - 1;
      if (round > pr.conflictAt) pr.settled = true;
      return results[Math.min(round, results.length - 1)];
    } } } };
  const res = await drive(db, run, engine, 12);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES').length, 0, 'no engine fix filed');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  assert.match(prompts[4], /Rule 2, short sentences: the note has 26 words/, 'the note went back to the build with the gate\'s words');
  assert.ok(pr.opened.every(b => !/Note: .*on the blocking card and as a count/.test(b)), 'the pull request never took the 26-word note');
  assert.match(pr.body, /^Note: A work stream now shows which outcomes in other streams wait on its work\.$/m);
});

// Replay of a live run (pull request 253, run record of 2026-12-21): two fix rounds spent on the walkthrough and the picture,
// then a round that settled a conflict with main gave its note again with title, note and picture but no steps. The pull
// request took a body with no "Steps:" line and its gate failed with no fix round left: the engine filed itself a fix. The pull
// request now keeps a note field it already holds when a later round leaves that field out.
test('a late round that leaves the walkthrough out of its note keeps the steps the pull request holds: no fault and no question', async () => {
  const { noteGap } = await import('../scripts/pr-kind.mjs');
  const CONTROLS = ['.oc-card'];
  const pr = { body: null, opened: [], conflictAt: 2 };
  let round = 0;
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify(pr.body == null ? [] : [{ number: 253, html_url: 'https://github.com/o/r/pull/253', body: pr.body, head: asked(line) }]);
    if (line.startsWith('gh pr create') || line.startsWith('gh pr edit 253')) { pr.body = args[args.indexOf('--body') + 1]; pr.opened.push(pr.body); return 'https://github.com/o/r/pull/253'; }
    return '';
  };
  const gate = () => {
    const gap = noteGap(pr.body);
    if (gap) return gap;
    const steps = JSON.parse(/^Steps: (.*)$/m.exec(pr.body)?.[1] ?? '[]');
    return steps.filter(s => !CONTROLS.includes(s.target)).map(s => `the step "${s.text}" marks "${s.target}", which is no control of the app`).join('\n');
  };
  const hub = { ...github({ repo: 'o/r', run: gh }),
    pr: async () => {
      const conflicting = round === pr.conflictAt && !pr.settled;
      const red = !conflicting && !!gate();
      return { state: conflicting || red ? 'open' : 'merged', conflicting, behind: false, head: `h${round}`, checks: { failing: red ? ['gate'] : [], pending: [], cancelled: [] } };
    },
    rerunFailed: undefined, // these tests are about the fix round's body: the first-failure rerun has its own test
    checks: async () => ({}), failedTests: async () => [], failedLog: async () => `== gate\n${gate()}` };
  const { code, waits } = builtins({ github: hub });
  // The conflict round's fields, as the run record holds them: no "steps".
  const late = { status: 'done', prKind: 'feature', title: "See a line's proof in stages", picture: '.github/notes/proof-stages.svg',
    note: 'A line card now shows its proof as stages: what the lock waits for, the target, and each check-in with its reason.' };
  const badSteps = [{ target: 'data-line', text: 'Open a line to see its proof in stages.' }];
  const goodSteps = [{ target: '.oc-card', text: 'The card shows the lock, the target and each check-in with its reason.' }];
  const results = [
    { ...late, result: 'built', steps: badSteps },
    { ...late, result: 'fix round 1', steps: badSteps },
    { ...late, result: 'fix round 2', steps: goodSteps },
    { ...late, result: 'merged origin/main into the branch' },
  ];
  const prompts = [];
  const flow = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'pr', kind: 'code', run: 'github.pr.open' },
    { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  const { db, run } = board(flow);
  const engine = { runbooks: { build: flow }, rules, code, waits,
    adapters: { tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => {
      prompts.push(instructions.join('\n'));
      round = prompts.length - 1;
      if (round > pr.conflictAt) pr.settled = true;
      return results[Math.min(round, results.length - 1)];
    } } } };
  const res = await drive(db, run, engine, 12);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(prompts.length, 4, 'the build, two fix rounds and the conflict round: no round sent back for the steps');
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES').length, 0, 'no engine fix filed');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  assert.ok(pr.opened.every(b => /^Steps: /m.test(b)), 'every body the pull request took holds its walkthrough');
  assert.match(pr.body, /^Steps: \[\{"target":"\.oc-card"/m, 'the steps of the last round that gave them');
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
test('a check that fails on main too starts no fix round and does not hold the merge: no fault and no question', async () => {
  const ok = (name, conclusion = 'SUCCESS') => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion });
  const rollup = [ok('readmerlin', 'FAILURE'), ok('auto-merge', 'SKIPPED'), ...['checks', 'analyze (python)', 'consumers', 'dependency-review', 'audit',
    'analyze (actions)', 'scans', 'test (3.11)', 'test (3.12)', 'test (3.14)', 'ci', 'CodeQL'].map(n => ok(n)), { __typename: 'StatusContext', context: 'public-scan', state: 'SUCCESS' }];
  const onMain = [['ci', 'success'], ['checks', 'success'], ['test (3.12)', 'success'], ['audit', 'failure'], ['analyze (python)', null, 'in_progress'],
    ['readmerlin', 'failure'], ['analyze', 'success']].map(([name, conclusion, status = 'completed'], i) => ({ id: 100 - i, name, status, conclusion }));
  const pr = { open: false, merged: false };
  const calls = [];
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify(pr.open ? [{ number: 94, html_url: 'https://github.com/o/r/pull/94', body: '', head: asked(line) }] : []);
    if (line.startsWith('gh pr create')) { pr.open = true; return 'https://github.com/o/r/pull/94'; }
    if (line.includes('commits/main/check-runs')) return JSON.stringify({ check_runs: onMain });
    if (line.includes('compare/abc...main')) return JSON.stringify({ files: [], commits: [] });
    if (line.startsWith('gh pr view 94 --json files')) return JSON.stringify({ files: [{ path: 'a.mjs' }] });
    if (line.startsWith('gh pr view 94')) return JSON.stringify({ state: pr.merged ? 'MERGED' : 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', statusCheckRollup: rollup,
      headRefName: 'of/S-1', headRefOid: 'abc', baseRefName: 'main', isCrossRepository: false, changedFiles: 1, title: 't' });
    if (line.startsWith('git rev-parse --verify refs/heads/of/S-1')) return 'abc\n';
    if (line.startsWith('gh pr merge 94')) { pr.merged = true; return ''; }
    return '';
  };
  const hub = github({ repo: 'o/r', run: gh });
  assert.deepEqual((await hub.pr(94)).checks.failing, [], 'the README check, red on main too, is not counted');
  assert.equal(await hub.mergeIfReady(94), 'merged', 'the host says unstable (a check it does not require failed), and that check is red on main too');
  pr.merged = false;
  const { code, waits } = builtins({ github: hub });
  const flow = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'pr', kind: 'code', run: 'github.pr.open' },
    { id: 'arm', kind: 'code', run: 'github.pr.arm' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  const { db, run } = board(flow);
  const prompts = [];
  const engine = { runbooks: { build: flow }, rules, code, waits,
    adapters: { tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return { status: 'done', result: 'fixed the lint', prKind: 'fix' }; } } } };
  const res = await drive(db, run, engine);
  assert.equal(prompts.length, 1, 'the build only: no fix round for a check red on main');
  assert.ok(calls.some(c => c.startsWith('gh pr merge 94 --auto')), 'the merge is armed');
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES' || /^Fix the engine fault/.test(t.title ?? '')).length, 0, 'no engine fix filed');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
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

// Replay of a live run (pull request 665): the build and both fix rounds ended done with no "prKind", so the pull request opened
// with no kind line and the kind check failed it each time. The fix rounds asked for a line of the description, which the build
// cannot write, so the rounds ran out and the engine filed itself a fix. A change whose build names no kind now opens as a fix,
// and an open pull request with no kind line takes it at the next open.
test('a build that names no kind opens its pull request as a fix, so the kind check passes: no fault and no question', async () => {
  const { kindOf, KINDS } = await import('../scripts/pr-kind.mjs');
  const pr = { body: null };
  const gh = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
    if (line.includes('pulls?state=open&head=')) return JSON.stringify(pr.body == null ? [] : [{ number: 665, html_url: 'https://github.com/o/r/pull/665', body: pr.body, head: asked(line) }]);
    if (line.startsWith('gh pr create') || line.startsWith('gh pr edit 665')) { pr.body = args[args.indexOf('--body') + 1]; return 'https://github.com/o/r/pull/665'; }
    return '';
  };
  // The kind check as it ran (scripts/pr-kind.mjs): it reads the kind from the pull request's body.
  const red = () => !KINDS.includes(kindOf(pr.body));
  const hub = { ...github({ repo: 'o/r', run: gh }),
    pr: async () => ({ state: red() ? 'open' : 'merged', conflicting: false, behind: false, head: 'h1', checks: { failing: red() ? ['kind', 'gate'] : [], pending: [], cancelled: [] } }),
    rerunFailed: undefined, // these tests are about the fix round's body: the first-failure rerun has its own test
    checks: async () => ({}), failedTests: async () => [], failedLog: async () => '== kind\nThis pull request names no kind.' };
  const { code, waits } = builtins({ github: hub });
  // The results as the run record holds them: done, a short result, and no kind.
  const results = [{ status: 'done', result: 'built' }, { status: 'done', result: 'fix round 1' }, { status: 'done', result: 'fix round 2' }];
  let rounds = 0;
  const flow = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }, { id: 'pr', kind: 'code', run: 'github.pr.open' },
    { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  const { db, run } = board(flow);
  const engine = { runbooks: { build: flow }, rules, code, waits,
    adapters: { tracker: local({ db }), github: hub, agent: { run: async () => results[Math.min(rounds++, results.length - 1)] } } };
  const res = await drive(db, run, engine);
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(rounds, 1, 'the build alone: no fix round');
  assert.equal(kindOf(pr.body), 'fix');
  assert.equal(db.meta(`kind:${run}`), 'fix', 'the outcome review reads the kind it opened with');
  assert.equal(db.tickets().filter(t => t.parent === 'FIXES' || /^Fix the engine fault/.test(t.title)).length, 0, 'no engine fix filed');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question to the owner');
  // The pull request already open with no kind line takes it at the next open, as the waiting ticket runs again.
  pr.body = 'Part of S-1\n\nBuilt by Outcome Factory.';
  await code['github.pr.open']({ db, run, key: `${run}:build/pr`, ticket: db.ticket('S-1'), outputs: { make: results[2] }, step: {} });
  assert.equal(kindOf(pr.body), 'fix');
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

test('behindBase reads whether the pull request branch lacks commits of its base', async () => {
  for (const [behind_by, want] of [[3, true], [0, false]]) {
    const run = async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      if (line.includes('api rate_limit')) return JSON.stringify({ resources: { core: { remaining: 5000, reset: 9e9 }, graphql: { remaining: 5000, reset: 9e9 } } });
      if (line.includes('pr view')) return JSON.stringify({ baseRefName: 'main', headRefOid: 'abc' });
      if (line.includes('compare/main...abc')) return JSON.stringify({ behind_by });
      return '';
    };
    assert.equal(await github({ repo: 'o/r', run }).behindBase(4), want);
  }
});

// Replay of a live run (a build whose gate failed on a timing-sensitive test that main had already fixed): the checks failed on the
// first head, no fix round had touched it, and the same head passed when its failed jobs ran again. The engine now runs them once
// before the first fix round, so the run ends with no fault, no fix ticket and no question.
test('a gate that fails once on a head no fix round touched passes on the rerun: no fix round, no fault, no question', async () => {
  const { db, run } = board();
  let prompts = 0, reruns = 0, red = true;
  const engine = { runbooks: { build }, rules,
    waits: { merged: () => { if (red) throw Object.assign(new Error('checks failed on pull request 861: gate'), { checksFailed: true, kind: 'checks-failed', pr: 861, head: 'h1', failedTests: [], failedLog: '' }); return true; } },
    adapters: { tracker: local({ db }), github: { rerunFailed: async () => { reruns++; red = false; } }, agent: { run: async () => { prompts++; return { status: 'done', result: 'ok' }; } } } };
  let res = await executeRun(db, run, engine);
  assert.equal(res.state, 'waiting', 'the failed jobs run again');
  assert.equal(reruns, 1);
  assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
  res = await executeRun(db, run, engine);
  assert.equal(res.state, 'done');
  assert.equal(prompts, 1, 'only the build: no fix round');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question');
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title)).length, 0, 'no fix ticket');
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

// Replay of a live run (pull request 868): two fix rounds cured two real failures, then the third head failed on one timing-sensitive
// test of another change and passed when its failed jobs ran again. The rounds were spent, so the engine filed a fault. It now runs the
// failed jobs again once on the head the last round made, so the run ends with no fault, no fix ticket and no question.
test('a gate that fails on the head of the last fix round passes on the rerun: no fault, no fix ticket, no question', async () => {
  const { db, run } = board();
  let prompts = 0, reruns = 0, round = 0, flaky = true;
  const engine = { runbooks: { build }, rules,
    waits: { merged: () => {
      if (round < 2 || flaky) throw Object.assign(new Error('checks failed on pull request 868: gate'), { checksFailed: true, kind: 'checks-failed', pr: 868, head: `h${round}`, failedTests: [], failedLog: '' });
      return true; } },
    adapters: { tracker: local({ db }), github: { rerunFailed: async () => { reruns++; if (round >= 2) flaky = false; } },
      agent: { run: async () => { prompts++; if (prompts > 1) round++; return { status: 'done', result: 'ok' }; } } } };
  // The first failure reruns once on its untouched head and still fails (a real fault), then two fix rounds; the third head fails again.
  let res;
  for (let i = 0; i < 12; i++) {
    res = await executeRun(db, run, engine);
    if (res.state === 'done' || !db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 })) break;
  }
  assert.equal(res.state, 'done');
  assert.equal(prompts, 3, 'the build and two fix rounds');
  assert.equal(reruns, 2, 'one rerun of the untouched head and one of the last round\'s head');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question');
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title)).length, 0, 'no fix ticket');
});

test('a linter summary line in a failed log is no failed test, so the fix round is not told to run a test that does not exist', () => {
  const log = ['lint\tRun\tx eslint...Failed', 'lint\tRun\t✖ 1 problem (1 error, 0 warnings)', 'lint\tRun\t  1 error and 0 warnings potentially fixable with the `--fix` option.', 'lint\tRun\t✖ 3 problems (3 errors, 0 warnings)'].join('\n');
  assert.deepEqual(failedTestsIn(log), []);
  assert.deepEqual(failedTestsIn('✖ real test name (1.2ms)').map(t => t.name), ['real test name']);
});

// Replay of a live run (pull request 870): the gate failed on one timing-bound test of the engine's own suite. The branch was behind
// main on the first failure and was brought up to date, which did not cure it (main had no fix yet), so two fix rounds ran. Main then
// fixed the test, and the last head failed again, behind main again. The run's one catch-up was spent, so the branch was never
// brought up to date again and the run filed a fault. A catch-up now counts for each head: the branch is updated, the gate passes.
test('a branch that falls behind main after its fix rounds is brought up to date once more: no fault, no fix ticket, no question', async () => {
  const { db, run } = board();
  let prompts = 0, round = 0, behind = true, updates = 0, updated = false;
  const failedTests = () => [{ name: round >= 2 ? 'another timing-bound test' : 'the live client load (18 connections, 3 change streams) with 1 job running keeps the engine to its counted work in 10 s', file: 'tests/serve-idle-clients.test.mjs' }];
  const engine = { runbooks: { build }, rules,
    waits: { merged: () => {
      if (updated) return true;
      throw Object.assign(new Error('checks failed on pull request 870: gate'), { checksFailed: true, kind: 'checks-failed', pr: 870, head: `h${round}`, failedTests: failedTests(), failedLog: '' }); } },
    adapters: { tracker: local({ db }),
      github: { behindBase: async () => behind, updateBranch: async () => { updates++; behind = false; updated = updates > 1; }, rerunFailed: async () => { if (round >= 2) behind = true; } },
      agent: { run: async () => { prompts++; if (prompts > 1) round++; return { status: 'done', result: 'ok' }; } } } };
  let res;
  for (let i = 0; i < 16; i++) {
    res = await executeRun(db, run, engine);
    if (res.state === 'done' || !db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 })) break;
  }
  assert.equal(res.state, 'done');
  assert.equal(prompts, 3, 'the build and two fix rounds');
  assert.equal(updates, 2, 'the branch was brought up to date on the first head and again on the last head');
  assert.equal(db.entries('S-1', 'question').length, 0, 'no question');
  assert.equal(db.tickets().filter(t => /^Fix the engine fault/.test(t.title)).length, 0, 'no fix ticket');
});

// Replay of live pull requests 1196, 1296 and 1281 (OSS-5955): the same test failed before and after an update, and main kept moving,
// so each new head earned another update and another rerun, and no agent was sent the failure.
const named = n => () => Object.assign(new Error('checks failed on pull request 9: gate'), { checksFailed: true, kind: 'checks-failed', pr: 9, head: n.head ?? `h${n.i++}`, failedTests: [{ name: n.test }], failedLog: '' });
test('a test that fails again after an update goes to its fix round with its name: no second update, no rerun', async () => {
  const { db, run } = board();
  const n = { i: 0, test: 'held-card: a held fault that stops every start' };
  let updates = 0, reruns = 0; const prompts = [];
  const engine = { runbooks: { build }, rules, waits: { merged: () => { throw named(n)(); } },
    adapters: { tracker: local({ db }), github: { behindBase: async () => true, updateBranch: async () => { updates++; }, rerunFailed: async () => { reruns++; } },
      agent: { run: async ({ instructions }) => { prompts.push(instructions.join('\n')); return { status: 'done', result: 'ok' }; } } } };
  let res = await executeRun(db, run, engine);
  assert.equal(res.state, 'waiting'); assert.equal(updates, 1);
  assert.ok(db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
  res = await executeRun(db, run, engine);
  assert.equal(res.redo, 'make', 'the fix round');
  assert.equal(updates, 1, 'no second update'); assert.equal(reruns, 0, 'no rerun');
  assert.ok(db.entries('S-1', 'finding').some(x => x.key.startsWith('catchup:') && x.body.tests.includes(n.test)), 'the names are kept with the update');
});

test('other tests failing after an update allow a second update, never a third', async () => {
  const { db, run } = board();
  const n = { i: 0, test: 'a' }; let updates = 0;
  const engine = { runbooks: { build }, rules, waits: { merged: () => { throw named(n)(); } },
    adapters: { tracker: local({ db }), github: { behindBase: async () => true, updateBranch: async () => { updates++; }, rerunFailed: async () => {} }, agent: { run: async () => ({ status: 'done', result: 'ok' }) } } };
  const go = async () => { const r = await executeRun(db, run, engine); db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 }); return r; };
  await go(); n.test = 'b'; await go(); assert.equal(updates, 2); n.test = 'c'; n.head = 'last';
  assert.equal((await go()).redo, undefined, 'the failed jobs run again once, as before'); assert.equal((await go()).redo, 'make'); assert.equal(updates, 2, 'no third update');
});

test('an update recorded without names goes to its fix round at the next failure', async () => {
  const { db, run } = board();
  db.addEntry({ ticket: 'S-1', kind: 'finding', key: `catchup:${run}:build/merged:old`, body: { updated: 9, head: 'old' } });
  let updates = 0;
  const engine = { runbooks: { build }, rules, waits: { merged: () => { throw named({ i: 1, test: 'x' })(); } },
    adapters: { tracker: local({ db }), github: { behindBase: async () => true, updateBranch: async () => { updates++; }, rerunFailed: async () => { updates += 10; } }, agent: { run: async () => ({ status: 'done', result: 'ok' }) } } };
  const res = await executeRun(db, run, engine);
  assert.equal(res.redo, 'make'); assert.equal(updates, 0);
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
