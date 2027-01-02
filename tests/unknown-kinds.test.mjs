// The kinds of engine fault that still ended as unknown each have a cause code of their own, read from the typed flag on the error that the
// real code raises (never from its words): the record of the failed step holds the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { exec } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { END_CHECKS, walkEndChecks } from '../src/end-checks.mjs';
import { CODES } from '../src/fault-record.mjs';
import { liveParts } from '../src/live-check.mjs';

const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=none', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const hooksAt = repo => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: join(repo, '.git', 'hooks') }); // the engine's git runs no hooks unless told
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };

// The record a failed step leaves when its code throws `e`.
async function recordOf(e) {
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  await executeRun(db, 'S-1#1', { runbooks: { build: rb }, code: { make: () => { throw e; } }, rules, adapters: { tracker: local({ db }) } });
  const [r] = db.keyed('fault:').filter(x => x.kind === 'fault');
  return r.body;
}
const endCheck = name => END_CHECKS.find(x => x.name === name);

function owing(extra) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G-1', source: 'test', title: 'The goal', body: '## Done when\n- Line one\n- Line two\n- Line three', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'T-1', source: 'test', title: 'Rule on the design', body: 'Goal\n\n## Done when\n- The owner rules on the design\n- After his ruling it files the build tickets for the next lines', job: 'build', intent: 'open', parent: 'G-1', line: 1 });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const step = { id: 'make', kind: 'agent', index: 'i.md' };
  return { db, c: { db, run: 'r1', sid: 'build/make', at: 'r1:build/make', step, runbook: { id: 'build', steps: [step] }, ticket: db.ticket('T-1'), adapters: {}, rules: {}, found: [], required: false, ...extra } };
}

test('a build that ends done with tickets owed twice ends as filing-owed', async () => {
  const { db, c } = owing({ out: { status: 'done', result: 'Build tickets for lines 2 to 4 are filed after his ruling', noChange: true } });
  db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'filing-owed:r1:build/make', body: { text: 'x' } });
  const { fail } = await endCheck('filingOwed')(c);
  assert.match(fail.message, /done with tickets owed and none filed/);
  assert.equal((await recordOf(fail)).code, 'filing-owed');
});

test('a build that says its gate failed and names no finding ends as gate-no-findings', async () => {
  const { c } = owing({ out: { status: 'done', gate: 'fail' } });
  const { fail } = endCheck('gateNoFindings')(c);
  const r = await recordOf(fail);
  assert.equal(r.code, 'gate-no-findings');
  assert.equal(r.place.file, 'src/end-checks.mjs');
});

test('git refusing a range of branches this checkout lacks ends as unknown-revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-kinds-'));
  g(root, 'init', '-q', '-b', 'main');
  g(root, 'commit', '-q', '--allow-empty', '-m', 'start');
  const e = await exec('git', ['log', 'refs/remotes/origin/main...refs/heads/of/b-1'], { cwd: root }).then(() => null, x => x);
  assert.equal(e.code, 128);
  assert.match(e.message, /ambiguous argument/);
  assert.equal((await recordOf(e)).code, 'unknown-revision');
});

test('a push the hook stops for want of its settings file ends as push-screen-unset, and a refusal after it stays push-screen-refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-kinds-'));
  const repo = join(root, 'repo'), origin = join(root, 'origin.git');
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'clone', '-q', origin, repo);
  g(repo, 'config', 'core.hooksPath', join(repo, '.git', 'hooks'));
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'start');
  const hook = join(repo, '.git', 'hooks', 'pre-push');
  const put = body => { writeFileSync(hook, `#!/bin/sh\n${body}\nexit 1\n`); chmodSync(hook, 0o755); };
  put('echo "spillproof pre-push: no settings file: private patterns not checked" >&2');
  const e = await exec('git', ['push', 'origin', 'HEAD:main'], { cwd: repo, env: hooksAt(repo) }).then(() => null, x => x);
  assert.equal(e.code, 1);
  assert.equal(e.faultCause, 'push-screen-unset');
  assert.equal((await recordOf(e)).code, 'push-screen-unset');
  put('echo "spillproof pre-push: no settings file: private patterns not checked" >&2; echo "spillproof pre-push: refused: owner-remark x3" >&2');
  const e2 = await exec('git', ['push', 'origin', 'HEAD:main'], { cwd: repo, env: hooksAt(repo) }).then(() => null, x => x);
  assert.equal(e2.faultCause, 'push-screen-refused');
});

test('a saved commit on neither the local branch nor the remote ends as saved-commit-missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-kinds-'));
  const origin = join(root, 'origin.git'), repo = join(root, 'repo');
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'clone', '-q', origin, repo);
  g(repo, 'config', 'core.hooksPath', join(repo, '.git', 'hooks'));
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'start'); g(repo, 'push', '-q', 'origin', 'HEAD:main');
  const wt = worktrees({ repo, dir: join(root, 'wt') });
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  const path = await wt.open('R-1', 'T-1');
  writeFileSync(join(path, 'work.txt'), 'edit\n');
  const saved = await wt.close('R-1', { ticket: 'T-1' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:1', body: { run: 'R-1', cause: 'withdrawn:order', head: saved.head, files: saved.files, leftOut: saved.leftOut, kept: saved.kept, commits: saved.commits, machine: 'here', minutes: 1, tokens: 1, whole: saved.whole } });
  const branch = g(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/of/').trim().split('\n')[0];
  g(origin, 'branch', '-D', branch).toString();
  g(repo, 'branch', '-D', branch);
  g(repo, 'update-ref', '-d', `refs/remotes/origin/${branch}`); // a stale tracking ref would still hold the commit
  g(repo, 'reflog', 'expire', '--expire=now', '--all'); g(repo, 'gc', '-q', '--prune=now'); g(origin, 'reflog', 'expire', '--expire=now', '--all'); g(origin, 'gc', '-q', '--prune=now'); // the remote holds no copy either
  const e = await wt.open('R-2', 'T-1', undefined, { ...saved, key: 'saved:R-1:1' }).then(() => null, x => x);
  assert.ok(e?.missingSaved, 'the real start raised the error');
  assert.match(e.message, /is on neither the local branch nor/);
  assert.equal((await recordOf(e)).code, 'saved-commit-missing');
});

test('a pull request closed without merging ends as pr-closed', async () => {
  assert.equal(CODES['pr-closed'].engine, true);
  assert.equal((await recordOf(Object.assign(new Error('pull request 9 closed without merging'), { kind: 'fatal', faultCause: 'pr-closed', closed: true }))).code, 'pr-closed');
});

// The run record of a step that ended blocked four times: its result named a statement of fact as its live check.
test('a live part worded as a statement is read as a question and the step goes on', () => {
  const part = 'The pages workflow on main has deployed it, and the live page shows the new order';
  const { c } = owing({ out: { status: 'done', result: 'drawn', leftOut: [{ part, state: 'live', repo: 'r' }] } });
  assert.deepEqual(endCheck('liveDoing')(c), { go: true });
  assert.deepEqual(liveParts(c.out), [`Is this true now: ${part}?`]);
});

// A run record of build/make: the part opened with "Set" and went back twice, and the run ended blocked. It now stays the ticket's own work.
test('a live part that asks for a step goes back once, then stays open as own work with no fault', async () => {
  const part = 'Set READERS=off with the address and token on the production machine, so shadow requests actually go out';
  const { db, c } = owing({ out: { status: 'done', result: 'x', leftOut: [{ part, state: 'live', repo: 'r' }] } });
  const a = endCheck('liveDoing')(c);
  assert.match(a.back.key, /^live-does:/);
  assert.equal(a.back.otherwise, undefined);
  const walked = await walkEndChecks({ ...c, refuse: () => false }, [endCheck('liveDoing')]);
  assert.deepEqual(walked, { done: true });
  assert.equal(c.out.leftOut[0].state, 'own');
  assert.deepEqual(liveParts(c.out), []);
  assert.equal(db.entries('T-1', 'note').filter(x => x.key.startsWith('live-does-kept:')).length, 1);
});

// A run record of a build step: a part opening "Check that" was read as a step and ended as live-step-handed.
test('a live part that opens with "Check that" is read as the fact, and the step goes on', () => {
  const part = 'Check that the next weekly repo-health run shows a code scanning alert for a Scorecard check below its pass mark';
  const { c } = owing({ out: { status: 'done', result: 'x', leftOut: [{ part, state: 'live', repo: 'r' }] } });
  assert.deepEqual(endCheck('liveDoing')(c), { go: true });
  assert.deepEqual(liveParts(c.out), ['Is this true now: the next weekly repo-health run shows a code scanning alert for a Scorecard check below its pass mark?']);
});
