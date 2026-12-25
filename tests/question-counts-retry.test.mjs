// `questions count --retry` and the start pass that closes failure questions the engine now retries by rule (docs/reference/questions.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { bundleOf } from '../src/runner.mjs';
import { ask } from '../src/questions.mjs';
import { question } from '../src/until.mjs';
import { retryCount, retryTerms, formatTerms } from '../src/question-counts.mjs';
import { closeFailureAsks, RULE_SINCE } from '../src/retry-close.mjs';
import { recordFail, recordHandled, handledSince } from '../src/step-fails.mjs';
import { joinHold } from '../src/cause.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
const SID = 'build/make', CHOICES = [{ label: 'Try again', description: 'runs again' }, { label: 'Drop it', description: 'stops' }];
let serial = 0;
const world = () => {
  const db = open(':memory:');
  for (const id of ['A-1', 'A-2', 'A-3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build' });
  return db;
};
// A failed step that waits on an open question, as the engine stored it on 2026-12-23 (class other on the question, whatever the step's).
function broken(db, ticket, { cls = 'other', error = 'gh exited 1', failed = null, joins = null, text = 'The agent could not finish this: x' } = {}) {
  const run = `${ticket}#${++serial}`;
  assert.ok(db.startRun({ id: run, ticket, job: 'build', runbook: bundleOf({ build }, 'build') }));
  const failure = { error, kind: 'fatal', class: cls, ...(failed ? { failed } : {}) };
  let out;
  if (joins) { joinHold(db, ticket, joins, 'joins'); out = { failure, joins, until: question(joins.ticket, joins.round) }; }
  else { const round = ask(db, ticket, { text, choices: CHOICES, class: 'other', need: { kind: 'step', step: SID }, suggestion: 'Try again', evidence: ['e'] }); out = { failure, asked: round, until: question(ticket, round, { answer: true }) }; }
  db.setStep(run, SID, 'waiting', out);
  db.moveRun(run, [db.runsOf(ticket).find(r => r.id === run).state], 'waiting', {});
  return { run, round: out.asked };
}

test('failure questions asked before the rule (a "could not finish" and a Try again on a break), both open, read above 0', () => {
  const db = world();
  broken(db, 'A-1', { failed: { reason: 'r', tried: 't', suggestion: 's' } });
  broken(db, 'A-2');
  assert.ok(retryCount(db, 24) > 0);
  assert.ok(retryCount(db, 24) >= 3, 'two open questions on steps of no owner class, and no retry by rule on record');
});

test('each of the four parts adds, and the count is 0 only with one rule retry on record and nothing else', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  assert.equal(retryCount(db, 24), 1, 'd: no failed step retried by rule yet');
  // a. a failed step nothing answered
  recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'boom' });
  assert.equal(retryCount(db, 24), 2, 'a adds');
  // a retry on record answers it, and ends d
  recordHandled(db, { ticket: 'A-1', sid: SID }, 'retry', { n: 1 });
  assert.equal(retryCount(db, 24), 0);
  // b. retried more than unknownTries times before a fix or wait
  for (let i = 0; i < 3; i++) recordHandled(db, { ticket: 'A-1', sid: SID }, 'retry', { n: i + 2 });
  assert.equal(retryCount(db, 24, { unknownTries: 3 }), 1, 'b adds: 4 retries, limit 3');
  recordHandled(db, { ticket: 'A-1', sid: SID }, 'fix', { fix: 'F-1' });
  assert.equal(retryCount(db, 24, { unknownTries: 3 }), 1, 'the fix came after the retries');
  assert.equal(retryCount(db, 24, { unknownTries: 4 }), 0);
  // c. an open question on a failed step of no owner class
  broken(db, 'A-2');
  assert.equal(retryCount(db, 24, { unknownTries: 4 }), 1, 'c adds');
  // a failure in an owner class is no part of c
  broken(db, 'A-3', { cls: 'money' });
  assert.equal(retryCount(db, 24, { unknownTries: 4 }), 1);
});

test('a cancelled ticket and a Stop on the outbound screen count nothing', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  recordHandled(db, { ticket: 'A-3', sid: SID }, 'retry', {});
  recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'outbound screen refused: x the owner refused' });
  db.upsertTicket({ id: 'A-2', source: 'local', title: 'A-2', job: 'build', intent: 'cancelled' });
  recordFail(db, { ticket: 'A-2', run: 'x', sid: SID, class: 'other', error: 'boom' });
  assert.equal(retryCount(db, 24), 0);
});

test('at start an open failure question with two joined tickets closes once, all three steps run again, a money question stays, and a second start changes nothing', () => {
  const db = world();
  const a = broken(db, 'A-1', { error: 'same break' });
  const j2 = broken(db, 'A-2', { error: 'same break', joins: { ticket: 'A-1', round: a.round } });
  const j3 = broken(db, 'A-3', { error: 'same break', joins: { ticket: 'A-1', round: a.round } });
  db.upsertTicket({ id: 'M-1', source: 'local', title: 'M-1', job: 'build' });
  const m = broken(db, 'M-1', { cls: 'money', error: 'budget' });
  assert.equal(closeFailureAsks(db), 1);
  assert.equal(db.openQuestion('A-1'), null, 'closed');
  assert.equal(db.openQuestion('M-1')?.round, m.round, 'money stays open');
  assert.ok(db.entries('A-1', 'note').some(e => e.key === `settled:A-1:${a.round}` && /retries this by rule now/.test(e.body.text)));
  assert.ok(db.kv(RULE_SINCE) > 0);
  for (const [t, r] of [['A-1', a.run], ['A-2', j2.run], ['A-3', j3.run]]) {
    const s = db.waitingStep(r);
    assert.equal(s.output.kind, 'retry', t);
    assert.equal(s.output.asked, undefined);
    assert.equal(s.output.joins, undefined);
    assert.equal(s.output.until.kind, 'time');
    assert.equal(handledSince(db, t, SID, 'retry').length, 1);
  }
  assert.equal(db.waitingStep(m.run).output.asked, m.round, 'the money step still waits on its question');
  const before = JSON.stringify([db.keyed('stephandled:').length, db.keyed('settled:').length, db.entries('A-1', 'instruction').length]);
  assert.equal(closeFailureAsks(db), 0);
  assert.equal(JSON.stringify([db.keyed('stephandled:').length, db.keyed('settled:').length, db.entries('A-1', 'instruction').length]), before, 'a second start changes nothing');
});

test('a stop halfway is finished at the next start: a question closed by the rule whose step still waits on it runs again once', () => {
  const db = world();
  const a = broken(db, 'A-1');
  db.addEntry({ ticket: 'A-1', kind: 'note', round: a.round, key: `settled:A-1:${a.round}`, body: { text: 'closed' } });
  db.kv(`retry-closed:A-1:${a.round}`, '1');
  assert.equal(closeFailureAsks(db), 0);
  assert.equal(db.waitingStep(a.run).output.kind, 'retry');
  closeFailureAsks(db);
  assert.equal(handledSince(db, 'A-1', SID, 'retry').length, 1);
});

test('a ticket in Canceled is not moved by the start pass', () => {
  const db = world();
  const a = broken(db, 'A-1');
  db.upsertTicket({ id: 'A-1', source: 'local', title: 'A-1', job: 'build', intent: 'cancelled' });
  assert.equal(closeFailureAsks(db), 0);
  assert.equal(db.waitingStep(a.run)?.output.asked, a.round);
});

test('the command prints one number, and a database it cannot read prints none and exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qcount-'));
  const run = cfg => spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'count', '--retry', '--config', cfg], { encoding: 'utf8' });
  const good = join(dir, 'good.db'), conf = join(dir, 'good.json');
  open(good).close();
  writeFileSync(conf, JSON.stringify({ db: 'good.db' }));
  const ok = run(conf);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout.trim(), /^\d+$/);
  const bad = join(dir, 'bad.db'), badConf = join(dir, 'bad.json');
  writeFileSync(bad, 'this is not a database, it is plain text that sqlite cannot open as one'.repeat(40));
  writeFileSync(badConf, JSON.stringify({ db: 'bad.db' }));
  const r = run(badConf);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), '');
  const missing = join(dir, 'none.json');
  writeFileSync(missing, JSON.stringify({ db: 'none.db' }));
  assert.equal(run(missing).status, 1);
});

test('a failed step with a later hold and no retry counts 0, and one with nothing later still counts 1', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  recordHandled(db, { ticket: 'A-3', sid: SID }, 'retry', {});
  recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'boom' });
  assert.equal(retryCount(db, 24), 1, 'nothing answers the failure');
  recordHandled(db, { ticket: 'A-1', sid: SID }, 'hold', { n: 1 });
  assert.equal(retryCount(db, 24), 0, 'a later hold handles it');
});

test('a failed step sent back by diagnosis, or held by a not-on-main or conflict hold, counts 0 in part a; with no answer it counts 1', () => {
  for (const how of ['send-back', 'not-on-main-hold', 'conflict-hold']) {
    const db = world();
    db.kv(RULE_SINCE, String(db.now() - 1000));
    recordHandled(db, { ticket: 'A-3', sid: SID }, 'retry', {});
    recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'branch does not build on origin/main' });
    assert.equal(retryCount(db, 24), 1, `no answer yet (${how})`);
    recordHandled(db, { ticket: 'A-1', sid: SID }, how, {});
    assert.equal(retryCount(db, 24), 0, `${how} answers it`);
  }
});

test('a send-back is no retry by rule in part b', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  recordHandled(db, { ticket: 'A-3', sid: SID }, 'retry', {});
  for (let i = 0; i < 6; i++) recordHandled(db, { ticket: 'A-1', sid: SID }, 'send-back', {});
  assert.equal(retryCount(db, 24, { unknownTries: 1 }), 0);
});

test('a failed step of a done ticket counts nothing, and a park answers a failed step', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  recordHandled(db, { ticket: 'A-3', sid: SID }, 'retry', {});
  recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'boom' });
  recordFail(db, { ticket: 'A-2', run: 'x', sid: SID, class: 'other', error: 'boom' });
  assert.equal(retryCount(db, 24), 2);
  db.upsertTicket({ id: 'A-1', source: 'local', title: 'A-1', job: 'build', intent: 'closed' });
  assert.equal(retryCount(db, 24), 1, 'the ticket is done');
  recordHandled(db, { ticket: 'A-2', sid: SID }, 'park', {});
  assert.equal(retryCount(db, 24), 0, 'parked in Backlog');
});

test('retries before the step last passed are not counted against the limit in part b', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 100000));
  for (let i = 0; i < 3; i++) recordHandled(db, { ticket: 'A-1', sid: SID }, 'retry', { n: i + 1 });
  const run = 'A-1#pass';
  assert.ok(db.startRun({ id: run, ticket: 'A-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  db.setStep(run, SID, 'done', {});
  recordHandled(db, { ticket: 'A-1', sid: SID }, 'retry', { n: 1 });
  assert.equal(retryTerms(db, 24, { unknownTries: 3 }).b.length, 0, '1 retry since the pass');
});

test('the terms list the step ids and a reason, and their lengths add up to the count', () => {
  const db = world();
  db.kv(RULE_SINCE, String(db.now() - 1000));
  recordFail(db, { ticket: 'A-1', run: 'x', sid: SID, class: 'other', error: 'boom' });
  const t = retryTerms(db, 24);
  assert.deepEqual(t.a.map(x => x.id), [`A-1 ${SID}`]);
  assert.match(t.a[0].why, /last handled never/);
  assert.equal(t.d.length, 1);
  assert.equal(retryCount(db, 24), 2);
  const text = formatTerms(t);
  assert.match(text, /^a\. failed step with no answer: 1\n\tA-1 build\/make\t/);
  assert.equal(text.split('\n').at(-1), '2');
});

test('the command prints the terms with --terms', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qterms-'));
  open(join(dir, 'g.db')).close();
  writeFileSync(join(dir, 'g.json'), JSON.stringify({ db: 'g.db' }));
  const r = spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'count', '--retry', '--terms', '--config', join(dir, 'g.json')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^a\. failed step with no answer: 0\n.*\nd\. rule not yet seen: 1\n\trule\t.*\n1\n$/s);
});

test('at start a question whose step has no retry left stays open', () => {
  const db = world();
  const a = broken(db, 'A-1');
  for (let i = 0; i < 3; i++) recordHandled(db, { ticket: 'A-1', sid: SID }, 'retry', { n: i + 1 });
  assert.equal(closeFailureAsks(db, { unknownTries: 3 }), 0);
  assert.equal(db.openQuestion('A-1')?.round, a.round);
  assert.equal(handledSince(db, 'A-1', SID, 'retry').length, 3);
});
