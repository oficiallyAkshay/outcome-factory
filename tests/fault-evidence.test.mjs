// A fix ticket for an engine fault holds the record's evidence, leaks nothing private, joins the open fix of the same fault, and the
// untyped count reads 0 for a complete record with its ticket (src/fixes.mjs, src/fault-record.mjs, src/fault-untyped.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileFix } from '../src/diagnose.mjs';
import { recordFault, sameFault, recordOf } from '../src/fault-record.mjs';
import { untypedCount } from '../src/fault-untyped.mjs';
import { remember, forget } from '../src/secrets.mjs';
import { screened } from '../src/engine.mjs';

const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
function board(now) {
  const db = open(':memory:', now ? { now } : {});
  db.upsertTicket({ id: 'FIXES', source: 'local', title: 'Engine fixes', job: 'review' });
  db.upsertTicket({ id: 'O-1', source: 'local', title: 'An outcome', job: 'review' });
  return { db, adapters: { tracker: local({ db }) } };
}
const ticket = (db, id) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', parent: 'O-1', outcome: 'O-1' });
const check = (log = 'line a\nline b') => Object.assign(new Error('checks failed on pull request 7: gate'), { checksFailed: true, failing: ['gate'], failedTests: [{ name: 'adds up' }], failedLog: log });
const kinds = { 'checks-failed': 'checks-failed', unknown: 'unknown' };
async function fail(db, adapters, id, { code = 'checks-failed', e = check(), run = `${id}#1`, sid = 'build/merged', error = e.message } = {}) {
  recordFault(db, { code, ticket: id, run, sid, e, error });
  return fileFix(db, { ticket: id, run, sid, error, found: { where: 'engine', kind: kinds[code] ?? code, cause: 'The checks fail.' } }, adapters, rules);
}
const text = (db, id) => db.ticket(id).body;

const MAIL = ['pat.lee', 'example.org'].join('@');
test('a fix for a failed check holds the step, the check, the test names and the log lines', async () => {
  const { db, adapters } = board();
  ticket(db, 'S-1');
  const fix = await fail(db, adapters, 'S-1');
  const body = text(db, fix);
  assert.match(body, /^Cause code: checks-failed$/m);
  assert.match(body, /^Step: build\/merged$/m);
  assert.match(body, /^Last run: S-1#1 \(try 0\)$/m);
  assert.match(body, /^Engine version: \S+/m);
  assert.match(body, /^Place: no place: verdict$/m);
  assert.match(body, /^Check: gate; tests: adds up$/m);
  assert.match(body, /^Log:\n {4}line a\n {4}line b$/m);
  assert.equal(recordOf(db, 'S-1#1', 'build/merged').body.fix, fix, 'the record keeps the id of its fix');
});

test('an email address, a home folder path and a secret value in the error are not in the ticket, whole or through the engine screen', async () => {
  const { db, adapters } = board();
  ticket(db, 'S-1');
  remember('sk-live-0123456789abcdef');
  try {
    const dirty = 'failed for ' + MAIL + ' at ' + ['', 'Users', 'pat'].join('/') + '/work/app/x.mjs and key sk-live-0123456789abcdef';
    const wrapped = screened(adapters, { screen: { tracker: false }, db });
    const fix = await fail(db, wrapped, 'S-1', { code: 'unknown', e: new Error(dirty), error: dirty });
    const body = text(db, fix), title = db.ticket(fix).title;
    for (const bad of [MAIL, ['', 'Users', 'pat'].join('/'), 'sk-live-0123456789abcdef']) assert.ok(!body.includes(bad) && !title.includes(bad), `${bad} is not in the ticket`);
    assert.match(body, /\[email\]/);
    assert.match(body, /\[home\]/);
    const raw = await wrapped.tracker.create({ title: 'A', body: 'mail ' + MAIL + ' key sk-live-0123456789abcdef in ' + ['', 'home', 'pat'].join('/') + '/x', parent: 'O-1' });
    assert.ok(!/pat\.lee|sk-live|home.pat/.test(db.ticket(raw.id).body), 'a new ticket is masked too');
  } finally { forget(); }
});

test('the same fault joins the open fix and adds one comment a day; another step files its own', async () => {
  const { db, adapters } = board();
  ticket(db, 'S-1'); ticket(db, 'S-2');
  const first = await fail(db, adapters, 'S-1');
  const again = await fail(db, adapters, 'S-2', { run: 'S-2#1', e: check('line c') });
  assert.equal(again, first, 'a failed check joins by check and test names');
  const comments = () => db.entries(first, 'comment').length;
  const before = comments();
  ticket(db, 'S-3');
  assert.equal(await fail(db, adapters, 'S-3', { run: 'S-3#1', e: check('line d') }), first);
  assert.equal(comments(), before, 'no second comment on the same day');
  const other = await fail(db, adapters, 'S-3', { run: 'S-3#2', sid: 'build/other', e: check() });
  assert.notEqual(other, first, 'another step is another fault');
});

test('sameFault: step, then place or code; unknown and checks-failed never match by code alone', () => {
  const a = { code: 'unknown', step: 's/a', place: { file: 'src/x.mjs', line: 1, function: 'f' }, error_name: 'error' };
  assert.ok(sameFault(a, { ...a, place: { file: 'src/x.mjs', line: 99, function: 'f' }, version: '9' }), 'never a line number');
  assert.ok(!sameFault(a, { ...a, place: { file: 'src/y.mjs', line: 1, function: 'f' } }), 'unknown never matches by code alone');
  assert.ok(!sameFault(a, { ...a, step: 's/b' }));
  const r = { code: 'result-shape', step: 's/a' };
  assert.ok(sameFault(r, { ...r, error: 'other words' }), 'a typed code matches by code');
  assert.ok(!sameFault({ code: 'checks-failed', step: 's/a' }, { code: 'checks-failed', step: 's/a' }));
  assert.ok(!sameFault({ ...r, checks: { names: ['gate'], tests: ['t'] } }, { ...r, checks: { names: ['gate'], tests: ['u'] } }));
});

// The untyped count: one planted fault for each part reads 1; a complete record with its ticket reads 0.
const NOW = 10 * 3_600_000;
function counted() {
  const { db, adapters } = board(() => NOW);
  ticket(db, 'S-1');
  return { db, adapters };
}
const body = (over = {}) => ({ code: 'result-shape', engine: true, source: 'failed', ticket: 'S-1', run: 'S-1#1', step: 'build/make', lastRun: { run: 'S-1#1', try: 1 }, stepKind: 'agent', function: 'make', version: '1', commit: null, thrown: false, noPlace: 'verdict', error: 'x', ...over });
const plant = (db, key, b) => db.addEntry({ ticket: 'S-1', kind: 'fault', key, body: b });

test('the untyped count reads 0 for one complete record with its ticket and 1 for each part', async () => {
  const { db, adapters } = counted();
  const fix = await fail(db, adapters, 'S-1', { code: 'result-shape', e: Object.assign(new Error('shape'), {}), sid: 'build/make' });
  assert.equal(untypedCount(db, 24), 0, 'a complete record with its ticket');
  const base = untypedCount(db, 24);
  const parts = {
    'a code not listed': b => ({ ...b, code: 'made-up' }),
    'no step': b => ({ ...b, step: 'none' }),
    'no place and no reason': b => { const { noPlace, ...r } = b; return r; },
    'a place on a code with none': b => ({ ...b, place: { file: 'src/x.mjs', line: 1 }, noPlace: undefined }),
    'a place in a reporter': b => ({ ...b, code: 'unknown', thrown: true, place: { file: 'src/diagnose.mjs', line: 1 }, noPlace: undefined, retriesSpent: 0 }),
    'a failed check with no log': b => ({ ...b, code: 'checks-failed', checks: { names: ['gate'], tests: [], log: '' } }),
  };
  let n = 0;
  for (const [name, edit] of Object.entries(parts)) {
    plant(db, `fault:P-${++n}:build/make:1`, edit(body()));
    assert.equal(untypedCount(db, 24), base + n, `${name} reads 1`);
  }
  // A fix ticket whose text lacks a label, a fix with no record, and an event with no record.
  db.upsertTicket({ id: 'FX-1', source: 'local', title: 'fix', body: 'no labels', parent: 'FIXES' });
  db.addEntry({ ticket: 'O-1', kind: 'made', key: 'diagnose:S-1:r:s:k', body: { id: 'FX-1' } });
  assert.equal(untypedCount(db, 24), base + n + 1, 'a fix with no record and no labels reads 1');
  db.addEvent({ key: 'engine:step.failed:Z#1:build/make:1', source: 'engine', type: 'step.failed', ticket: 'S-1', payload: { run: 'Z#1', step: 'build/make' } }, { handled: true });
  assert.equal(untypedCount(db, 24), base + n + 2, 'an event with no record reads 1');
  assert.ok(fix);
});

test('the untyped count reads 1 when the window holds no record', () => {
  const { db } = counted();
  assert.equal(untypedCount(db, 24), 1);
});
