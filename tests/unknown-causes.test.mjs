// Each kind of error the engine used to file as unknown has its own cause code, read from the thrown error's flag, never from its words.
// Every error here comes from the code that raises it in production: a real killed process, the real pull request step and merge wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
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
  for (const c of Object.keys(RAISED)) assert.equal(CODES[c]?.engine, true, c);
  assert.deepEqual(Object.keys(RAISED), ['agent-killed', 'behind-base', 'branch-parted', 'base-moved', 'head-moved', 'diff-unreadable', 'audit-no-findings', 'no-filing-door', 'remote-main-unread', 'worktree-branch', 'note-refused', 'not-a-work-tree', 'unknown-repo', 'pr-closed']);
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

test('a release note that breaks the writing rules after every send-back ends as note-refused', async () => {
  const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'pr', kind: 'code', run: 'github.pr.open' }] };
  const db = open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'of-cause-'));
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Search loads', body: 'Let a user search.', job: 'build', intent: 'open', repo: 'app' });
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  assert.ok(db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const feature = { status: 'done', result: 'Built.', prKind: 'feature', title: 'Search the loads list', note: 'Things are made better. Improves things.', picture: '.github/notes/search.svg', steps: [{ target: '.oc-search', text: 'Type a city.' }] };
  const hub = { changed: async () => true, changedFiles: async () => ['src/search.mjs'], push: async () => 'pushed', openPr: async () => 'https://github.com/o/r/pull/7' };
  const adapters = { tracker: local({ db }), githubFor: () => hub, agent: { run: async () => feature, dir: async () => dir } };
  const engine = { runbooks: { build }, rules, adapters, code: builtins(adapters).code };
  let res = await executeRun(db, 'ABC-1#1', engine);
  for (let i = 0; res.state === 'waiting' && i < 6; i++) { assert.ok(db.moveRun('ABC-1#1', ['waiting'], 'running', { claimUntil: db.now() + 60_000 })); res = await executeRun(db, 'ABC-1#1', engine); }
  const rec = faults(db).at(-1);
  assert.equal(rec.body.code, 'note-refused', JSON.stringify(res));
  assert.equal(rec.body.step, 'build/pr');
});

test('a pull request that keeps falling behind its base leaves a behind-base record, and the merge goes on', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => (t += 10) });
  const pr = { state: 'open', conflicting: false, behind: true, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h' };
  const updated = [], github = { pr: async () => pr, checks: async () => ({}), updateBranch: async n => { updated.push(n); } };
  const { waits } = builtins({ github });
  const code = { opened: ({ db, run }) => { db.setPr(run, 100); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 5 }], slots: 5, runbooks, code, waits });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'ship', outcome: 'A-1', intent: 'open', repo: 'r' });
  for (let i = 0; i < 12; i++) { t += 61_000; db.addEvent({ key: `e:A-1:${i}`, source: 'github', type: 'check.finished', ticket: 'A-1', payload: {} }); await c.tick(); await c.settle(); }
  assert.ok(updated.length > 6, `updated ${updated.length} times`);
  const [r, ...more] = faults(db);
  assert.equal(r?.body.code, 'behind-base');
  assert.equal(more.length, 0, 'one record for the run and step');
  assert.equal(db.run('A-1#1')?.state === 'failed', false, 'the step does not break');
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

test('a pull request closed without merging ends as pr-closed, not unknown', async () => {
  const pr = { state: 'closed', conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h' };
  const { waits } = builtins({ github: { pr: async () => pr } });
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  const rb = { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] };
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ ship: rb }, 'ship') }));
  const engine = { runbooks: { ship: rb }, code: { opened: ({ db, run }) => { db.setPr(run, 100); return true; } }, waits, rules, adapters: { tracker: local({ db }) } };
  await executeRun(db, 'S-1#1', engine);
  const rec = faults(db).at(-1);
  assert.equal(rec.body.code, 'pr-closed');
  assert.deepEqual(db.keyed('unknown:S-1#1:'), [], 'no timed retry of an error with a cause');
});

test('a pull request closed without merging goes back to the build, which opens a new one, with no question', async () => {
  let state = 'closed';
  const pr = () => ({ state, conflicting: false, behind: false, checks: { failing: [], pending: [], cancelled: [] }, branch: 'b', head: 'h' });
  const { waits } = builtins({ github: { pr: async () => pr() } });
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  const rb = { id: 'ship', steps: [{ id: 'make', kind: 'agent', index: 'make.md' }, { id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged', onConflict: 'make', maxRedo: 2 }] };
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ ship: rb }, 'ship') }));
  let opened = 0;
  const agent = { run: async () => ({ status: 'done', result: 'ok' }) };
  const engine = { runbooks: { ship: rb }, code: { opened: ({ db, run }) => { db.setPr(run, 100 + ++opened); if (opened > 1) state = 'merged'; return true; } }, waits, rules, adapters: { agent, tracker: local({ db }) } };
  const first = await executeRun(db, 'S-1#1', engine);
  assert.equal(first.redo, 'make', 'the closed pull request sends the run back to its build');
  assert.equal(db.pr('S-1#1'), null, 'the closed pull request is forgotten');
  assert.match(db.entries('S-1', 'instruction').at(-1).body.text, /pull request 101 was closed/i);
  assert.ok(db.moveRun('S-1#1', ['waiting'], 'running', { claimUntil: db.now() + 60_000 }));
  const second = await executeRun(db, 'S-1#1', engine);
  assert.equal(opened, 2, 'a new pull request opened');
  assert.equal(db.pr('S-1#1'), 102);
  assert.equal(db.openQuestion('S-1'), null);
  assert.deepEqual(faults(db), []);
  assert.notEqual(second.state, 'failed');
});
