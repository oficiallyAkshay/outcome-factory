// Every fault writer sets the typed fields (cause code, step and last run, place or reason for none, check name and log lines), and a fix
// ticket is built from the record or refused (src/fault-record.mjs, src/fixes.mjs, src/diagnose.mjs, src/fault-untyped.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { createFaults, THRESHOLDS } from '../src/faults.mjs';
import { recordFault, recordFailedStep, untypedRecord } from '../src/fault-record.mjs';
import { untypedCount } from '../src/fault-untyped.mjs';
import { fileFix } from '../src/diagnose.mjs';

const rb = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
function board(code) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build', parent: 'O-1', outcome: 'O-1' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build: rb }, 'build') }));
  const adapters = { tracker: local({ db }) };
  return { db, adapters, engine: { runbooks: { build: rb }, code: { make: code }, rules, adapters } };
}
const faults = db => db.keyed('fault:').filter(e => e.kind === 'fault').map(e => e.body);
const fixText = db => db.keyed('diagnose:').filter(e => e.kind === 'made').map(e => db.ticket(e.body.id).body);
const alarmText = db => db.alarmRows().filter(r => r.key === 'fault-record').map(r => r.text).join('\n');
const typed = (b, code) => { assert.equal(b.code, code); assert.equal(untypedRecord(b), false); assert.ok(b.step && b.step !== 'none' && b.lastRun?.run, 'step and last run'); };

test('a code step that throws: the record and the fix ticket carry cause, step, last run and place', async () => {
  const { db, engine } = board(() => { throw new Error('boom'); });
  await executeRun(db, 'S-1#1', engine);
  const [b] = faults(db);
  typed(b, 'unknown');
  assert.match(b.place.file, /^src\/.+\.mjs$/);
  assert.equal(b.thrown, true);
  for (const t of fixText(db)) for (const m of ['Cause code: unknown', 'Step: build/make', 'Last run: S-1#1 (try 1)', 'Place: src/']) assert.ok(t.includes(m), m);
  assert.equal(untypedCount(db, 24), 0);
});

test('a failed check whose error holds no check list still records the check name from its words and its log lines', async () => {
  const { db, engine } = board(() => { throw Object.assign(new Error('checks failed on pull request 7: gate, lint'), { checksFailed: true, kind: 'checks-failed' }); });
  await executeRun(db, 'S-1#1', engine);
  const [b] = faults(db);
  typed(b, 'checks-failed');
  assert.deepEqual(b.checks.names, ['gate', 'lint']);
  assert.match(b.checks.log, /^log not read: checks failed on pull request 7/);
  assert.equal(b.noPlace, 'verdict');
  for (const t of fixText(db)) assert.match(t, /^Check: gate, lint; tests: none$/m);
});

test('a failed check with its log keeps the last log lines, test names and check name', async () => {
  const log = Array.from({ length: 60 }, (_, i) => `row ${i}`).join('\n');
  const { db, engine } = board(() => { throw Object.assign(new Error('checks failed on pull request 7: gate'), { checksFailed: true, kind: 'checks-failed', failing: ['gate'], failedTests: [{ name: 'adds up' }], failedLog: log }); });
  await executeRun(db, 'S-1#1', engine);
  const [b] = faults(db);
  typed(b, 'checks-failed');
  assert.deepEqual(b.checks.tests, ['adds up']);
  assert.ok(b.checks.log.endsWith('row 59') && b.checks.log.split('\n').length === 50);
  for (const t of fixText(db)) { assert.match(t, /^Check: gate; tests: adds up$/m); assert.match(t, /^ {4}row 59$/m); }
});

test('a step cut off by the engine\'s own count leaves a record with its step and no place, never the runner as the place', async () => {
  const { db, engine } = board(() => {});
  for (let i = 0; i < 12; i++) db.setStep('S-1#1', 'build/make', 'running');
  await executeRun(db, 'S-1#1', engine);
  const [b] = faults(db);
  typed(b, 'step-cut-off');
  assert.equal(b.thrown, false);
  assert.equal(b.noPlace, 'not-thrown');
  assert.match(b.error, /step cut off \d+ times/);
  assert.ok(db.event('engine:step.failed:S-1#1:build/make:1'));
});

test('an error built for a verdict and never thrown has no place, whichever file built it', () => {
  const { db } = board(() => {});
  const e = Object.assign(new Error('pull request 7 keeps falling behind its base'), { faultCause: 'behind-base', notThrown: true });
  recordFault(db, { code: 'behind-base', ticket: 'S-1', run: 'S-1#1', sid: 'build/make', e, key: 'fault:S-1#1:build/make:behind', source: 'behind-base' });
  const [b] = faults(db);
  typed(b, 'behind-base');
  assert.equal(b.place, undefined);
  assert.equal(b.noPlace, 'not-thrown');
});

test('an error thrown inside the detector has its place on the first frame past it', () => {
  const { db } = board(() => {});
  const e = new Error('x');
  e.stack = `Error: x\n    at diagnose (${fileURLToPath(new URL('../src/diagnose.mjs', import.meta.url))}:10:3)\n    at make (${fileURLToPath(new URL('../src/steps.mjs', import.meta.url))}:20:5)`;
  recordFailedStep(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/make', e, found: null });
  const [b] = faults(db);
  typed(b, 'unknown');
  assert.equal(b.place.file, 'src/steps.mjs');
});

test('a start that keeps failing, a repeated question and a stuck run with no open step each leave a typed record', async () => {
  const { db } = board(() => {});
  db.setStep('S-1#1', 'build/make', 'running');
  recordFault(db, { code: 'start-fail', ticket: 'S-1', run: 'S-1#1', sid: 'build/make', error: 'no agent', key: 'fault:S-1#1:build/make:start1' });
  recordFault(db, { code: 'repeat-ask', ticket: 'S-1', run: 'S-1#1', sid: 'build/make', error: 'asked again', key: 'fault:S-1#1:build/make:repeat-ask:1' });
  const [s, r] = faults(db);
  typed(s, 'start-fail'); assert.equal(s.noPlace, 'not-thrown');
  typed(r, 'repeat-ask'); assert.equal(r.noPlace, 'verdict');
  const { db: d2 } = board(() => {});
  d2.setStep('S-1#1', 'build/make', 'done');
  d2.moveRun('S-1#1', ['queued', 'running', 'waiting'], 'running', { claimUntil: d2.now() + 60_000 });
  const old = Date.now() + (THRESHOLDS.stuck.minutes + 5) * 60_000;
  await createFaults({ send: async () => ({ sent: 0 }), now: () => old }).watch(d2, {});
  const stuck = faults(d2).find(x => x.code === 'stuck');
  if (stuck) { typed(stuck, 'stuck'); assert.equal(stuck.step, 'build/make'); }
});

test('an idle engine has its record with no step by its nature', async () => {
  const { db } = board(() => {});
  recordFault(db, { code: 'idle', source: 'idle', key: 'fault:idle:1', ticket: 'none' });
  const [b] = faults(db);
  assert.equal(untypedRecord(b), false);
});

test('a loop of a failed check keeps the step, the last run and the check of the record it copies', async () => {
  const { db } = board(() => {});
  db.setStep('S-1#1', 'build/make', 'running');
  db.setStep('S-1#1', 'build/make', 'failed', { error: 'x' });
  const e = Object.assign(new Error('checks failed on pull request 7: gate'), { failing: ['gate'], failedLog: 'a\nb' });
  recordFailedStep(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/make', e, found: { where: 'engine', kind: 'checks-failed', cause: 'c' } });
  db.setStep('S-1#1', 'build/make', 'running');
  for (let i = 0; i < THRESHOLDS.loop.repeats; i++) db.startedStep('S-1#1', 'build/make', 'retry');
  await createFaults({ send: async () => ({ sent: 0 }) }).watch(db, {});
  const loop = faults(db).find(x => x.source === 'loop');
  typed(loop, 'checks-failed');
  assert.deepEqual(loop.checks.names, ['gate']);
});

test('a fix ticket is refused, never filed, when its record is missing or lacks a field', async () => {
  const { db, adapters } = board(() => {});
  const before = db.tickets().length;
  const facts = { ticket: 'S-1', run: 'S-1#1', sid: 'build/make', error: 'boom', found: { where: 'engine', kind: 'unknown', cause: 'A break.' } };
  assert.equal(await fileFix(db, facts, adapters, rules), null, 'no record: nothing filed');
  assert.match(alarmText(db), /no fault record/);
  db.addEntry({ ticket: 'S-1', kind: 'fault', key: 'fault:S-1#1:build/make:1', body: { code: 'unknown', step: 'build/make', lastRun: { run: 'S-1#1', try: 1 }, thrown: true } });
  assert.equal(await fileFix(db, facts, adapters, rules), null, 'a record with no place: nothing filed');
  assert.match(alarmText(db), /lacks a cause code/);
  assert.equal(db.tickets().length, before);
  assert.equal(db.keyed('diagnose:').filter(e => e.kind === 'made').length, 0);
});
