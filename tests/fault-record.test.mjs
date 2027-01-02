// The record of a broken step (src/fault-record.mjs): its code, place and evidence, and the second source of events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { recordFailedStep, CODES } from '../src/fault-record.mjs';
import { createFaults, THRESHOLDS } from '../src/faults.mjs';
import { local } from '../adapters/tracker/local.mjs';

const TABLE = {
  'once-only': ['none', false, true], 'no-pictures': ['none', false, true], 'result-shape': ['none', false, true], 'checks-failed': ['none', true, true],
  'private-words': ['none', false, true], 'no-rebase': ['code', false, false], 'not-on-main': ['code', false, false], 'update-conflict': ['code', false, false],
  archived: ['none', false, false], 'repeat-ask': ['none', false, true], 'start-fail': ['code', false, true], unknown: ['code', false, true],
  loop: ['none', false, true], stuck: ['none', false, true], idle: ['none', false, true], slow: ['none', false, true], connect: ['none', false, true], crash: ['none', false, true], uncaught: ['none', false, true], 'agent-failed': ['none', false, false], 'owner-stop': ['none', false, false], 'owner-class': ['none', false, false], 'result-field': ['none', false, true],
  'agent-killed': ['code', false, true], 'behind-base': ['code', false, true], 'branch-parted': ['code', false, true], 
  'base-moved': ['code', false, true], 'head-moved': ['code', false, true], 'diff-unreadable': ['code', false, true], 'audit-no-findings': ['code', false, true],
  'no-filing-door': ['code', false, true], 'remote-main-unread': ['code', false, true], 'worktree-branch': ['code', false, true], 'note-refused': ['code', false, true], 'not-a-work-tree': ['code', false, true], 'unknown-repo': ['code', false, true], 'branch-unread': ['code', false, true], 'pr-closed': ['code', false, true], 'unknown-revision': ['code', false, true], 'push-screen-unset': ['code', false, true], 'filing-owed': ['code', false, true], 'gate-no-findings': ['code', false, true], 'push-screen-refused': ['code', false, true], 'push-key-refused': ['code', false, true], 'engine-file-missing': ['code', false, true], 'pr-empty': ['code', false, true], 'saved-commit-missing': ['code', false, false], 'landing-unfinished': ['code', false, false], 'step-cut-off': ['code', false, true], 'landing-conflict': ['code', false, false], 'landing-checks-running': ['code', false, false], 'job-raw-database': ['code', false, true], 'intake-shape': ['code', false, true], 'old-history': ['code', false, false], 'replaced-repo': ['code', false, false], 'restart-unchanged': ['none', false, true], 'push-tip-behind': ['code', false, true], 'push-screen-main-text': ['code', false, true], 'live-step-handed': ['code', false, true], 'today-not-saved': ['code', false, true], 'engine-away': ['code', false, true], 'filing-refused': ['code', false, true], 'made-up-drawing': ['code', false, true], 'ticket-gone': ['code', false, true],
  'send-back': ['none', false, true], retry: ['none', false, true], redo: ['none', false, true],
};

const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
function board(code) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  const engine = { runbooks: { build: rb }, code: { make: code }, rules: { filing: { alarms: { under: 'FIXES', repo: 'engine' } } }, adapters: { tracker: local({ db }) } };
  return { db, engine };
}
const faults = db => db.keyed('fault:').filter(e => e.kind === 'fault');

test('the cause codes are exactly the fixed table', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(CODES).map(([k, v]) => [k, [v.place, v.checks, v.engine]])), TABLE);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(new URL('../src/fault-codes.json', import.meta.url), 'utf8')).codes), Object.keys(TABLE));
});

test('a code step that throws leaves one record with its code, step, try, function and the throwing place', async () => {
  const { db, engine } = board(() => { db.addEntry({ ticket: 'S-1', kind: 'nothing', body: {} }); });
  await executeRun(db, 'S-1#1', engine);
  const [r, ...more] = faults(db);
  assert.equal(more.length, 0);
  assert.equal(r.body.code, 'unknown');
  assert.equal(r.body.step, 'build/make');
  assert.equal(r.body.function, 'make');
  assert.equal(r.body.stepKind, 'code');
  assert.deepEqual(r.body.lastRun, { run: 'S-1#1', try: 1 });
  assert.equal(r.body.thrown, true);
  assert.match(r.body.place.file, /^src\/.+\.mjs$/);
  assert.ok(r.body.place.line > 0);
  assert.equal(r.body.retriesSpent, 0);
  assert.equal(r.body.noPlace, undefined);
  assert.equal(db.failCount('S-1#1', 'build/make'), 1);
  assert.ok(db.event('engine:step.failed:S-1#1:build/make:1'));
  assert.equal(db.pendingEvents().length, 0, 'handled: nothing acts on it');
});

test('a failed pull request check keeps the check name, the failing tests, the log lines and noPlace', async () => {
  const log = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
  const { db, engine } = board(() => { throw Object.assign(new Error('checks failed on pull request 7: gate'), { checksFailed: true, kind: 'checks-failed', failing: ['gate'], failedTests: [{ name: 'adds up' }], failedLog: log }); });
  await executeRun(db, 'S-1#1', engine);
  const [r] = faults(db);
  assert.equal(r.body.code, 'checks-failed');
  assert.deepEqual(r.body.checks.names, ['gate']);
  assert.deepEqual(r.body.checks.tests, ['adds up']);
  assert.equal(r.body.checks.log.split('\n').length, 50);
  assert.ok(r.body.checks.log.endsWith('line 79'));
  assert.equal(r.body.noPlace, 'verdict');
  assert.equal(r.body.place, undefined);
});

test('a loop is recorded with usage sharing off, with its event and no place in the detector', async () => {
  const { db } = board(() => {});
  db.setStep('S-1#1', 'build/make', 'running');
  for (let i = 0; i < THRESHOLDS.loop.repeats; i++) db.startedStep('S-1#1', 'build/make', 'send-back');
  const sent = [];
  const f = createFaults({ send: async (...a) => { sent.push(a); return { sent: 0 }; }, now: () => Date.now() });
  await f.watch(db, {});
  const [r] = faults(db);
  assert.equal(r.body.code, 'loop');
  assert.equal(r.body.source, 'loop');
  assert.equal(r.body.noPlace, 'send-back');
  assert.equal(r.body.place, undefined);
  assert.ok(db.keyed('engine:fault.seen').length === 0 && db.event(`engine:fault.seen:loop:S-1#1:build/make:1`), 'the event is stored');
  await f.watch(db, {});
  assert.equal(faults(db).length, 1, 'a second pass writes none');
});

test('a loop takes the code and place of the looped step\'s last record', async () => {
  const { db, engine } = board(() => { db.addEntry({ ticket: 'S-1', kind: 'nothing', body: {} }); });
  await executeRun(db, 'S-1#1', engine);
  db.moveRun('S-1#1', [db.run('S-1#1').state], 'running', { claimUntil: db.now() + 60_000 });
  db.setStep('S-1#1', 'build/make', 'running');
  for (let i = 0; i < THRESHOLDS.loop.repeats; i++) db.startedStep('S-1#1', 'build/make', 'retry');
  await createFaults({ send: async () => ({ sent: 0 }) }).watch(db, {});
  const [first, loop] = faults(db);
  assert.equal(first.body.code, 'unknown');
  assert.equal(loop.body.code, 'retry', 'an unknown fault takes the word of its repeat');
  assert.deepEqual(loop.body.place, first.body.place);
  assert.equal(loop.body.thrown, true);
  assert.equal(loop.body.source, 'loop');
});

test('a second write of the same failure adds none', () => {
  const { db } = board(() => {});
  db.setStep('S-1#1', 'build/make', 'running');
  db.setStep('S-1#1', 'build/make', 'failed', { error: 'x' });
  const at = { ticket: 'S-1', run: 'S-1#1', sid: 'build/make', e: new Error('x'), found: null };
  assert.ok(recordFailedStep(db, at));
  assert.equal(recordFailedStep(db, at), null);
  assert.equal(faults(db).length, 1);
});

test('a record write that throws leaves the step failed with its event, no record and one alarm', async () => {
  const { db, engine } = board(() => { throw new Error('boom'); });
  const add = db.addEntry;
  db.addEntry = e => { if (e.kind === 'fault') throw new Error('disk says no'); return add(e); };
  await executeRun(db, 'S-1#1', engine);
  assert.equal(faults(db).length, 0);
  assert.ok(db.event('engine:step.failed:S-1#1:build/make:1'));
  assert.equal(db.alarmed('fault-record').count, 1);
  assert.notEqual(db.runSteps('S-1#1').find(s => s.id === 'build/make')?.state, 'done');
});

test('a step that fails from waiting twice keeps a record of each cause, the newest last', () => {
  const { db } = board(() => {});
  db.setStep('S-1#1', 'build/merged', 'waiting', { until: { kind: 'time', at: db.now() + 60000 } });
  db.setStep('S-1#1', 'build/merged', 'failed', { error: 'merge conflict on pull request 210' });
  recordFailedStep(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/merged', e: new Error('merge conflict on pull request 210'), found: { where: 'rebase', kind: 'update-conflict' } });
  db.setStep('S-1#1', 'build/merged', 'waiting', { until: { kind: 'time', at: db.now() + 60000 } });
  db.setStep('S-1#1', 'build/merged', 'failed', { error: 'checks failed on pull request 210: ci' });
  const e = Object.assign(new Error('checks failed on pull request 210: ci'), { failing: ['ci'], failedLog: 'x' });
  recordFailedStep(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/merged', e, found: { where: 'engine', kind: 'checks-failed' } });
  assert.deepEqual(faults(db).map(f => f.body.code), ['update-conflict', 'checks-failed']);
});
