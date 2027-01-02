// Each kind of error the engine used to file as unknown has its own cause code, read from the thrown error's flag, never from its words.
// Every error here comes from the code that raises it in production: a real killed process, the real pull request step and merge wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { landingFault } from '../src/landing.mjs';
import { patchResumed } from '../adapters/agent/resume.mjs';
import { cellJob, jobLeft } from '../adapters/agent/cells.mjs';
import { JOB } from '../src/burst.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { exec } from '../adapters/exec.mjs';
import { routedAgent } from '../src/engine.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileFix, diagnose } from '../src/diagnose.mjs';
import { recordFault, RAISED, CODES } from '../src/fault-record.mjs';
import { unknownCount } from '../src/fault-untyped.mjs';
import { UNKNOWN_DONE } from '../src/fixes.mjs';

const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
const faults = db => db.keyed('fault:').filter(e => e.kind === 'fault');

function board(code, rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  return { db, engine: { runbooks: { build: rb }, code: { make: code }, rules, adapters: { tracker: local({ db }) } } };
}

test('the four codes are listed and the list names each as an engine fault', () => {
  for (const c of Object.keys(RAISED)) assert.equal(CODES[c]?.engine, !['saved-commit-missing', 'landing-unfinished', 'landing-conflict', 'landing-checks-running', 'old-history', 'replaced-repo'].includes(c), c); // main's alarm already carries the lost saved commit, so it files no fix
  assert.deepEqual(Object.keys(RAISED), ['agent-killed', 'behind-base', 'branch-parted', 'base-moved', 'head-moved', 'diff-unreadable', 'audit-no-findings', 'no-filing-door', 'remote-main-unread', 'worktree-branch', 'note-refused', 'not-a-work-tree', 'branch-unread', 'unknown-repo', 'pr-closed', 'pr-empty', 'unknown-revision', 'engine-file-missing', 'push-key-refused', 'push-screen-unset', 'saved-commit-missing', 'filing-owed', 'gate-no-findings', 'stuck', 'landing-unfinished', 'landing-conflict', 'landing-checks-running', 'job-raw-database', 'intake-shape', 'old-history', 'replaced-repo', 'push-screen-refused', 'push-screen-main-text', 'push-tip-behind', 'live-step-handed', 'today-not-saved', 'engine-away', 'filing-refused', 'made-up-drawing', 'ticket-gone', 'step-cut-off']);
});

test('a process killed by a signal ends as agent-killed, not unknown', async () => {
  const e = await exec('sh', ['-c', 'kill -9 $$']).then(() => null, x => x);
  assert.equal(e.code, null);
  assert.equal(e.signal, 'SIGKILL');
  assert.equal(e.faultCause, 'agent-killed');
  const { db, engine } = board(() => { throw e; });
  await executeRun(db, 'S-1#1', engine);
  const [r] = faults(db);
  assert.equal(r.body.code, 'agent-killed');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry of an error with a cause');
});

test('a process that exits with a code of its own is no agent-killed', async () => {
  const e = await exec('sh', ['-c', 'exit 3']).then(() => null, x => x);
  assert.equal(e.code, 3);
  assert.equal(e.faultCause, undefined);
});

test('diagnose reads the flag of each raised kind, never its words', () => {
  const db = open(':memory:');
  for (const k of Object.keys(RAISED)) assert.equal(diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/x', error: 'some words', cause: k }).kind, k);
  assert.equal(diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/x', error: 'the agent process was killed' }), null, 'the words alone name no cause');
});

test('an unknown fault filed twice is one ticket, and its Done when asks for its own code', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  for (const id of ['S-1', 'S-2']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', parent: 'O-1', outcome: 'O-1' });
  const adapters = { tracker: local({ db }) };
  const file = async id => {
    const e = new TypeError('a new kind of error'), run = `${id}#1`, sid = 'build/make';
    recordFault(db, { code: 'unknown', ticket: id, run, sid, e });
    return fileFix(db, { ticket: id, run, sid, error: e.message, found: { where: 'engine', kind: 'unknown', cause: 'The step broke and its run record shows no cause.' } }, adapters, rules);
  };
  const a = await file('S-1'), b = await file('S-2');
  assert.ok(a);
  assert.equal(b, a, 'the later case joins the open fix');
  assert.ok(db.ticket(a).body.includes(`- ${UNKNOWN_DONE}`));
  assert.equal(db.children('O-1').filter(k => /engine fault/.test(k.title ?? '')).length, 1);
});

test('the unknown count is 1 for an unknown past its retries with no ticket, 0 for one that passed on a retry', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  const rec = (run, n, spent) => recordFault(db, { code: 'unknown', ticket: 'S-1', run, sid: 'build/make', e: new Error('x'), key: `fault:${run}:build/make:${n}`, retriesSpent: spent });
  // a break that a retry cleared: 1 of 3 retries spent
  rec('S-1#1', 1, 0); rec('S-1#1', 2, 1); t += 10;
  // a record of another code in the window keeps the "no record" 1 out
  assert.equal(unknownCount(db, 24), 0, 'passed on a retry');
  rec('S-1#2', 1, 0); rec('S-1#2', 2, 1); rec('S-1#2', 3, 2); rec('S-1#2', 4, 3);
  assert.equal(unknownCount(db, 24), 1, 'past its retries, with no ticket filed');
  assert.equal(unknownCount(db, 24, { tries: 1 }), 2, 'past a lower limit.unknownTries');
});

test('the unknown count adds a code outside the list, leaves owner classes out, and reads 1 with no record', () => {
  const db = open(':memory:');
  assert.equal(unknownCount(db, 24), 1);
  db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/x:1', body: { code: 'made-up', step: 'build/x' } });
  db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/y:1', body: { code: 'owner-class', step: 'build/y' } });
  assert.equal(unknownCount(db, 24), 1);
});

test('a ticket whose repository adapters.repos does not list ends as unknown-repo, not unknown', () => {
  const agent = routedAgent({}, {});
  assert.throws(() => agent.dir({ ticket: { id: 'S-1', repo: 'made-up-repo' } }), e => e.faultCause === 'unknown-repo' && /no repo made-up-repo in adapters.repos/.test(e.message));
});

test('a push the pre-push screen refuses ends as push-screen-refused, not unknown', async () => {
  const plain = await exec('sh', ['-c', 'echo "spillproof pre-push: refused: owner-remark x3" >&2; exit 1']).then(() => null, x => x);
  assert.equal(plain.faultCause, undefined, 'a non-git command carries no cause');
  const git = await exec('git', ['-c', 'alias.screen=!sh -c \'echo "spillproof pre-push: refused: owner-remark x3" >&2; exit 1\'', 'screen']).then(() => null, x => x);
  assert.equal(git.faultCause, 'push-screen-refused');
  const { db, engine } = board(() => { throw git; });
  await executeRun(db, 'S-1#1', engine);
  assert.equal(faults(db)[0].body.code, 'push-screen-refused');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry');
});

test('the refusal of a push with no settings file, as the run record holds it, ends as push-screen-refused with no owner question', async () => {
  const text = 'spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: owner-remark x1\nspillproof pre-push: the file and line of each finding are in the private findings record on this machine\nerror: failed to push some refs to \'https://example.invalid/org/repo.git\'';
  const git = await exec('git', ['-c', `alias.screen=!f() { printf '%s\\n' "$1" >&2; exit 1; }; f`, 'screen', text]).then(() => null, x => x);
  assert.equal(git.faultCause, 'push-screen-refused');
  assert.match(git.message, /^git exited 1: .*spillproof pre-push: refused: owner-remark/s);
  const { db, engine } = board(() => { throw git; });
  await executeRun(db, 'S-1#1', engine);
  assert.equal(faults(db)[0].body.code, 'push-screen-refused');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry');
  assert.deepEqual(db.keyed('question:').filter(e => e.ticket === 'S-1'), [], 'no question to the owner');
});

test('replay: the agent step of a run whose own push the screen refused twice ends without a fault or a question to the owner', async () => {
  const text = 'spillproof pre-push: no settings file: private patterns not checked\nspillproof pre-push: refused: private-word x2\nspillproof pre-push: the file and line of each finding are in the private findings record on this machine\nerror: failed to push some refs to \'https://example.invalid/org/swarm.git\'';
  const git = await exec('git', ['-c', `alias.screen=!f() { printf '%s\\n' "$1" >&2; exit 1; }; f`, 'screen', text]).then(() => null, x => x);
  assert.equal(git.faultCause, 'push-screen-refused');
  const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }] };
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'of-cause-'));
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Search loads', body: 'Let a user search.', job: 'build', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  assert.ok(db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  let runs = 0;
  const hub = { changed: async () => true, push: async () => 'pushed' };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run: async () => { if (!runs++) throw git; return { status: 'done', result: 'Built.', prKind: 'fix' }; }, dir: async () => dir } };
  const engine = { runbooks: { build }, rules, adapters, code: builtins(adapters).code };
  let res = await executeRun(db, 'ABC-1#1', engine);
  for (let i = 0; res.state === 'waiting' && i < 6; i++) { assert.ok(db.moveRun('ABC-1#1', ['waiting'], 'running', { claimUntil: db.now() + 60_000 })); res = await executeRun(db, 'ABC-1#1', engine); }
  assert.deepEqual(faults(db), []);
  assert.equal(runs, 2);
  assert.match(db.entries('ABC-1', 'instruction')[0].body.text, /refused: private-word x2/);
  assert.equal(db.keyed('ask:').length, 0);
  assert.deepEqual(db.keyed('question:').filter(e => e.ticket === 'ABC-1'), []);
});

test('a push the guard refuses for a key, as the run record holds it, ends as push-key-refused with no owner question', async () => {
  const text = "push guard: refused: 1 key found in the new commits of a private repository (a key is never pushed)\nerror: failed to push some refs to 'https://example.invalid/org/repo.git'";
  const git = await exec('git', ['-c', `alias.screen=!f() { printf '%s\\n' "$1" >&2; exit 1; }; f`, 'screen', text]).then(() => null, x => x);
  assert.equal(git.faultCause, 'push-key-refused');
  assert.match(git.sendBack, /one commit of the same tree/);
  const { db, engine } = board(() => { throw git; });
  await executeRun(db, 'S-1#1', engine);
  assert.equal(faults(db)[0]?.body.code, 'push-key-refused');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry');
  assert.deepEqual(db.keyed('question:').filter(e => e.ticket === 'S-1'), [], 'no question to the owner');
});

test('a check that cannot read a file of the engine\'s own install ends as engine-file-missing with no owner question', async () => {
  const gone = join(mkdtempSync(join(tmpdir(), 'of-')), 'docs', 'design', 'some-file.json'); // as in the run record: ENOENT on open of an installed file
  const err = await import('node:fs').then(fs => { try { fs.readFileSync(gone, 'utf8'); } catch (e) { return e; } });
  assert.equal(err.code, 'ENOENT');
  const { db, engine } = board(() => { throw Object.assign(err, { faultCause: 'engine-file-missing' }); });
  await executeRun(db, 'S-1#1', engine);
  assert.equal(faults(db)[0]?.body.code, 'engine-file-missing');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry');
  assert.deepEqual(db.keyed('question:').filter(e => e.ticket === 'S-1'), [], 'no question to the owner');
});

test('a landing that is still open with no failed check ends with its own cause code, not unknown', async () => {
  const state = { on: 'green', pr: 49, branch: 'of/S-1', p: { checks: { failing: [], pending: [], missing: [] } } };
  const e = landingFault(state, { text: 'land it' });
  assert.equal(e.message, 'pull request 49 is open and not merged');
  assert.equal(e.faultCause, 'landing-unfinished');
  const { db, engine } = board(() => { throw Object.assign(e, { sendBack: undefined, landing: undefined }); });
  await executeRun(db, 'S-1#1', engine);
  const [r] = faults(db);
  assert.equal(r.body.code, 'landing-unfinished');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry as an unknown fault');
});

test('a landing in conflict with main repeated again and again ends with its own cause code, not unknown', async () => {
  const state = { on: 'conflict', pr: 1767, branch: 'of/S-1', p: { checks: { failing: [], pending: [], missing: [] } } };
  const e = landingFault(state, { text: 'land it' });
  assert.equal(e.message, 'merge conflict on pull request 1767');
  assert.equal(e.faultCause, 'landing-conflict');
  assert.equal(e.kind, 'conflict');
  const { db, engine } = board(() => { throw Object.assign(e, { sendBack: undefined, landing: undefined }); });
  await executeRun(db, 'S-1#1', engine);
  const [r] = faults(db);
  assert.equal(r.body.code, 'landing-conflict');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry as an unknown fault');
  assert.deepEqual(db.keyed('question:').filter(x => x.ticket === 'S-1'), [], 'no question to the owner');
});

test('a landing whose checks still run each time ends with its own cause code, not unknown', async () => {
  const state = { on: 'checks', pr: 195, branch: 'of/S-1', p: { checks: { failing: [], pending: ['gate'], missing: [] } } };
  const e = landingFault(state, { text: 'land it' });
  assert.equal(e.message, 'the checks of pull request 195 still run');
  assert.equal(e.faultCause, 'landing-checks-running');
  const { db, engine } = board(() => { throw Object.assign(e, { sendBack: undefined, landing: undefined }); });
  await executeRun(db, 'S-1#1', engine);
  const [r] = faults(db);
  assert.equal(r.body.code, 'landing-checks-running');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry as an unknown fault');
  assert.deepEqual(db.keyed('question:').filter(x => x.ticket === 'S-1'), [], 'no question to the owner');
});

test('an old run record of a landing in conflict, with no cause written, is read back to its own cause code', () => {
  const { db } = board(() => {});
  const found = diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/landed', error: 'merge conflict on pull request 1767', kind: 'conflict', class: null, failed: null, shape: false, cause: null });
  assert.equal(found?.where, 'engine');
  assert.equal(found?.kind, 'landing-conflict');
  for (const kind of [undefined, null, 'checks-failed']) assert.equal(diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/landed', error: 'merge conflict on pull request 1767', kind, class: null, failed: null, shape: false, cause: null })?.kind, 'landing-conflict', `kind ${kind}`);
  const ch = diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/landed', error: 'the checks of pull request 195 still run', kind: 'fatal', class: null, failed: null, shape: false, cause: null });
  assert.equal(ch?.kind, 'landing-checks-running', 'an old record of running checks reads back to its own cause');
  assert.equal(diagnose(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/landed', error: 'something else broke', kind: 'fatal', class: null, failed: null, shape: false, cause: null }), null, 'other text stays unknown');
});

test('a green pull request whose branch is behind main is sent back to merge main, not to merge again', () => {
  const state = { on: 'green', pr: 112, branch: 'of/S-1', p: { behind: true, checks: { failing: [], pending: [], missing: [] } } };
  const told = landingFault(state, { text: 'land it' }).sendBack;
  assert.match(told, /behind main/);
  assert.match(told, /merge origin\/main into this branch/);
  assert.match(told, /go on from step 3/);
  assert.doesNotMatch(told, /Go on from step 6/);
  assert.match(landingFault({ ...state, p: { ...state.p, behind: false } }, { text: 'land it' }).sendBack, /Go on from step 6/);
});

test('a job that goes on after a stop patches its resumed record through its handle, and one that reaches for the raw database ends with its own code', async () => {
  const { db, engine } = board(() => {});
  db.addEntry({ ticket: 'S-1', kind: 'resumed', key: 'resumed:S-1#1:1', body: { run: 'S-1#1', saved: 'saved:S-1#0:1', start: null, handover: 'h', how: 'handover', holds: true } });
  const h = db.forRun('S-1#1', db.run('S-1#1').epoch);
  patchResumed(h, h.entries('S-1', 'resumed')[0], { how: 'session' });
  assert.equal(db.entries('S-1', 'resumed')[0].body.how, 'session');
  assert.deepEqual({ ...h }.raw, undefined, 'a copy of the handle does not carry it');
  await executeRun(db, 'S-1#1', { ...engine, code: { make: () => { h.raw.prepare('SELECT 1'); } } });
  const [r] = faults(db);
  assert.equal(r.body.code, 'job-raw-database');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry as an unknown fault');
});

test('a green pull request that is a draft or blocked by a rule is told the cause, not only to merge', () => {
  const base = { on: 'green', pr: 130, branch: 'of/S-1' };
  const draft = landingFault({ ...base, p: { refused: 'draft', checks: { failing: [], pending: [], missing: [] } } }, { text: 'land it' }).sendBack;
  assert.match(draft, /still a draft/);
  assert.match(draft, /gh pr ready 130/);
  const blocked = landingFault({ ...base, p: { refused: 'blocked', checks: { failing: [], pending: [], missing: [] } } }, { text: 'land it' }).sendBack;
  assert.match(blocked, /rule of the repository blocks the merge/);
});

test('a green pull request whose merge was refused with no failed check and no conflict is told to end its turn, not to merge main', () => {
  const state = { on: 'green', pr: 113, branch: 'of/S-1', mergeError: 'the required check gate has not ended', p: { behind: false, conflicting: false, checks: { failing: [], pending: [], missing: [] } } };
  const told = landingFault(state, { text: 'land it' }).sendBack;
  assert.match(told, /end your turn as step 3 says and do not merge origin\/main/);
  assert.match(told, /Merge origin\/main only for a conflict that GitHub reports \(step 5\) or for a failed check \(step 4\)/);
});

test('a job sent to a burst cell is marked in the intake as JSON, and a value of the wrong shape ends with its own code', async () => {
  const { db, engine } = board(() => {});
  const strict = open(':memory:', { families: true });
  strict.kv(`${PLACE}S-1#1`, 'burst:cell7');
  cellJob(strict, 'S-1#1', true);
  assert.equal(strict.kvJson(`${JOB}cell7`), 'S-1#1', 'the mark holds the run');
  assert.equal(jobLeft(strict, 'cell7', null), true);
  cellJob(strict, 'S-1#1', false);
  assert.equal(strict.kv(`${JOB}cell7`), null, 'a job that ended closes the mark');
  await executeRun(db, 'S-1#1', { ...engine, code: { make: () => { strict.kv('push:told', 'S-1#1'); } } });
  const [r] = faults(db);
  assert.equal(r.body.code, 'intake-shape');
  assert.match(r.body.error ?? '', /must be shape json: not JSON/);
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry as an unknown fault');
});
