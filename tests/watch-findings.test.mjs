// The findings of a watch: a look may list what it saw, each with a fingerprint, a measure and the state it was seen on. The engine
// keeps each one per outcome and asks it once: not again while its fix ticket is open, after a fix only on a state that holds the
// fix, and after a skip only at twice the measure of the skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { shapeFaults, recordFindings, askedFindings, setFinding, containsFix, readFixes } from '../src/watch.mjs';

const BODY = 'Goal\n\n## Done when\n- the page is fast';
const seen = (measure, extra = {}) => ({ fingerprint: 'slow-page', measure, title: 'The page is slow', detail: 'p95 over 2 s', state: '1.4.0', ...extra });
const outcome = db => db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', body: BODY });
// One look: the findings it saw are kept, and the ones due are asked (one question per look that has any).
const look = (db, list) => { const due = recordFindings(db, 'G', list); if (due.length) askedFindings(db, 'G', due); return due.length ? 1 : 0; };

test('a look answer with findings passes the shape check; one with no fingerprint or a measure that is not a number is refused', () => {
  const lines = [{ line: 1, result: 'met' }];
  assert.deepEqual(shapeFaults({ verdict: 'met', lines, seen: [seen(3)] }), []);
  const faults = shapeFaults({ verdict: 'met', lines, seen: [seen(3, { fingerprint: '' }), seen('3 s'), seen(Number.NaN)] });
  assert.match(faults[0], /finding 1 has no "fingerprint"/);
  assert.match(faults[1], /finding 2 has a "measure" that is not a number/);
  assert.match(faults[2], /finding 3 has a "measure" that is not a number/);
  assert.match(shapeFaults({ verdict: 'met', lines, seen: { fingerprint: 'x' } })[0], /"seen" is not a list/);
});

test('the result contract keeps the findings of a look', () => {
  const r = parseResult('RESULT: {"status":"done","result":"r","verdict":"met","lines":[{"line":1,"result":"met"}],"seen":[{"fingerprint":"slow-page","measure":2.4,"title":"t","detail":"d","state":"1.4.0"}]}');
  assert.deepEqual(r.seen, [{ fingerprint: 'slow-page', measure: 2.4, title: 't', detail: 'd', state: '1.4.0' }]);
});

test('a refused finding goes back to the review and writes nothing; a whole one is kept by the look', async () => {
  const db = open();
  outcome(db);
  const { code } = builtins({ tracker: { name: 'fake', create: async () => ({ id: 'N-1' }) } });
  const apply = review => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  const wait = { line: 1, result: 'wait', next: 60, value: '2.4 s', method: 'p95 of the page' };
  await assert.rejects(apply({ verdict: 'wait', lines: [wait], seen: [seen('slow')] }), e => /"measure" that is not a number/.test(e.reask));
  assert.deepEqual(db.findings('G'), []);
  await apply({ verdict: 'wait', lines: [wait], seen: [seen(2.4)] });
  const [f] = db.findings('G');
  assert.deepEqual([f.fingerprint, f.measure, f.title, f.detail, f.seen, f.state, f.looks], ['slow-page', 2.4, 'The page is slow', 'p95 over 2 s', '1.4.0', 'new', 1]);
});

test('the same fingerprint seen on 3 looks gives 1 question, also after the database is closed and opened again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-findings-'));
  try {
    const path = join(dir, 'w.db');
    let db = open(path);
    outcome(db);
    let questions = look(db, [seen(3)]);
    questions += look(db, [seen(4)]);
    db.close();
    db = open(path);
    questions += look(db, [seen(5)]);
    assert.equal(questions, 1);
    const [f] = db.findings('G');
    assert.deepEqual([f.state, f.measure, f.looks], ['asked', 5, 3]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a skipped finding comes back at 2x its skip measure and not at 1.9x', () => {
  const db = open();
  outcome(db);
  look(db, [seen(10)]);
  setFinding(db, 'G', 'slow-page', { state: 'skipped' });
  assert.equal(db.findings('G')[0].skipMeasure, 10, 'the measure at the time of the skip is kept');
  assert.equal(look(db, [seen(19)]), 0, '1.9x is not asked');
  assert.equal(db.findings('G')[0].state, 'skipped');
  assert.equal(look(db, [seen(20)]), 1, '2x is asked again');
  assert.equal(db.findings('G')[0].state, 'asked');
});

test('a finding with an open fix ticket is not asked; a fixed one comes back only on a state that holds the fix', () => {
  const db = open();
  outcome(db);
  look(db, [seen(3)]);
  assert.throws(() => setFinding(db, 'G', 'slow-page', { state: 'fixing' }), /fix ticket/);
  setFinding(db, 'G', 'slow-page', { state: 'fixing', fix: 'N-9' });
  assert.equal(look(db, [seen(30)]), 0, 'its fix ticket is open');
  assert.deepEqual([db.findings('G')[0].state, db.findings('G')[0].fix], ['fixing', 'N-9']);
  setFinding(db, 'G', 'slow-page', { state: 'fixed', fixedIn: '1.5.0' });
  assert.equal(look(db, [seen(30, { state: '1.4.2' })]), 0, 'seen on a state without the fix');
  assert.equal(look(db, [seen(30)]), 0, 'seen on the old state');
  assert.equal(db.findings('G')[0].state, 'fixed');
  assert.equal(look(db, [seen(30, { state: 'v1.10.0' })]), 1, 'seen on a state that holds the fix');
  assert.equal(db.findings('G')[0].state, 'asked');
});

test('a dropped finding is never asked again; a state is a version, else the same name as the fix', () => {
  const db = open();
  outcome(db);
  look(db, [seen(3)]);
  setFinding(db, 'G', 'slow-page', { state: 'dropped' });
  assert.equal(look(db, [seen(3000)]), 0);
  assert.throws(() => setFinding(db, 'G', 'slow-page', { state: 'gone' }), /new, asked, fixing, fixed, skipped or dropped/);
  assert.throws(() => setFinding(db, 'G', 'other', { state: 'dropped' }), /no finding other/);
  assert.equal(containsFix('1.5.0', '1.5'), true);
  assert.equal(containsFix('1.4.9', '1.5.0'), false);
  assert.equal(containsFix('abc123', 'abc123'), true);
  assert.equal(containsFix('def456', 'abc123'), false);
  assert.equal(containsFix(null, '1.5.0'), false);
  assert.equal(containsFix('1.5.0', null), false);
});

test('a database written before the findings were kept takes their table when it opens, at the same schema number', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-findings-'));
  try {
    const path = join(dir, 'w.db');
    let db = open(path);
    outcome(db);
    db.raw.exec('DROP TABLE watch_findings');
    db.close();
    db = open(path);
    assert.equal(look(db, [seen(3)]), 1);
    assert.equal(db.ticket('G').title, 'Goal', 'its rows are kept');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a fix ticket that closes with no merged change hands its finding back to the watcher, never fixed with no fixedIn', async () => {
  const db = open();
  outcome(db);
  look(db, [seen(3)]);
  assert.throws(() => setFinding(db, 'G', 'slow-page', { state: 'fixed' }), /names where its fix is/);
  setFinding(db, 'G', 'slow-page', { state: 'fixing', fix: 'N-9' });
  db.upsertTicket({ id: 'N-9', source: 's', job: 'build', intent: 'closed', title: 'Fix' });
  const again = await readFixes(db, 'G', {});
  const [f] = db.findings('G');
  assert.deepEqual([f.state, f.fix, f.fixedIn ?? null], ['new', null, null]);
  assert.match(again.get('slow-page'), /closed with no merged change/);
});

test('a fixed finding with no fixedIn is repaired when the database opens: a planted fault is dropped, any other is asked again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-fixed-'));
  try {
    const file = join(dir, 'db.sqlite');
    const db = open(file);
    outcome(db);
    const put = (fingerprint, state, fixedIn) => db.putFinding('G', { fingerprint, title: 't', detail: 'd', measure: 1, seen: null, state, fix: 'F-1', fixedIn, looks: 1, at: 1 });
    put('app_fault:uncaught:web/app.js#plantedError', 'fixed', null);
    put('slow-page', 'fixed', '');
    put('kept', 'fixed', '1.2.0');
    db.close?.();
    const again = open(file);
    const by = Object.fromEntries(again.findings('G').map(f => [f.fingerprint, f]));
    assert.equal(by['app_fault:uncaught:web/app.js#plantedError'].state, 'dropped');
    assert.equal(by['slow-page'].state, 'new');
    assert.equal(by.kept.state, 'fixed');
    assert.equal(again.findings('G').filter(f => f.state === 'fixed' && !f.fixedIn).length, 0);
    again.close?.();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
