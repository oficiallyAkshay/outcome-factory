import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { findingsOf, picksOf, NONE, ELSE } from '../src/picks.mjs';
import { settle } from './fixtures/conductor-review.mjs';
import { withKey, titleKeys } from '../src/stage.mjs';
const bare = t => withKey(t.title, null); // the title without its line key

const COMMENT = 'Full audit, no break found: all green. Four findings for the owner to pick: (1) codeql-misses-javascript-and-python: the code scan reads only Swift; the website is never scanned. (2) no-security-policy: the repository has no SECURITY.md. (3) pip-without-require-hashes: the window tree installs without hashes. (4) stale-pull-request-105: an open pull request is three weeks old. Nothing filed until the owner picks.';
const FOUND = [
  { key: 'codeql-misses-javascript-and-python', title: 'codeql-misses-javascript-and-python', problem: 'the code scan reads only Swift; the website is never scanned.' },
  { key: 'no-security-policy', title: 'no-security-policy', problem: 'the repository has no SECURITY.md.' },
  { key: 'pip-without-require-hashes', title: 'pip-without-require-hashes', problem: 'the window tree installs without hashes.' },
  { key: 'stale-pull-request-105', title: 'stale-pull-request-105', problem: 'an open pull request is three weeks old.' }];
const picked = async (db, conductor, audit) => { await settle(db, { tracker: local({ db }) }, {}, conductor); return db.children(conductor).filter(c => c.id !== audit); }; // the owner's picks wait for the conductor's review; a review with no plan files them as tickets under the conductor itself
const AUDIT = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };

function setup(out) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Ensemble: full audit', parent: 'OSS-1', job: 'build', intent: 'open', labels: ['role:audit-pick'] });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const reported = [];
  const adapters = { agent: { run: async () => out }, tracker: local({ db }) };
  const code = { report: () => { reported.push(1); return 'reported'; } };
  const go = () => runJob(db, { run: 'OSS-2#1', runbook: AUDIT, ticket: db.ticket('OSS-2'), adapters, code });
  return { db, go, reported };
}

test('the words of a result are never read as findings', () => {
  assert.deepEqual(findingsOf({ status: 'done', result: COMMENT }), []);
  assert.deepEqual(findingsOf({ status: 'done', result: COMMENT, findings: FOUND }).map(x => x.key), ['codeql-misses-javascript-and-python', 'no-security-policy', 'pip-without-require-hashes', 'stale-pull-request-105']);
});

test('structured findings of the result are read before any text', () => {
  const f = findingsOf({ status: 'done', result: 'x', findings: [{ key: 'a-b', title: 'A thing', problem: 'It breaks', evidence: 'file:1' }] });
  assert.equal(f.length, 1);
  assert.equal(f[0].key, 'a-b');
  assert.equal(findingsOf({ status: 'done', result: 'No findings.', findings: 0 }).length, 0);
  assert.equal(findingsOf({ status: 'done', result: 'Built the thing' }).length, 0);
});

test('an audit step that ends with findings opens a multi-pick question and the ticket does not finish', async () => {
  const { db, go, reported } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  const q = db.openQuestion('OSS-2');
  assert.ok(q, 'a question is open');
  assert.equal(q.body.multi, true);
  assert.deepEqual(q.body.choices.map(c => c.label), ['The code scan reads only Swift', 'The repository has no SECURITY.md', 'The window tree installs without hashes', 'An open pull request is three weeks old', NONE, ELSE]);
  assert.equal(reported.length, 0, 'the report step has not run');
  assert.notEqual(db.ticket('OSS-2').stage, 'done');
});

test('a result with no findings finishes as before and asks nothing', async () => {
  const { db, go, reported } = setup({ status: 'done', result: 'Full audit, no finding.', findings: [] });
  const res = await go();
  assert.equal(res.state, 'done');
  assert.equal(db.openQuestion('OSS-2'), null);
  assert.equal(reported.length, 1);
});

test('the answer files only the picked findings as tickets under the conductor, then the ticket finishes', async () => {
  const { db, go, reported } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  await go();
  const round = db.openQuestion('OSS-2').round;
  assert.ok(answer(db, 'OSS-2', { round, choice: null, text: 'no-security-policy, stale-pull-request-105' }));
  const res = await go();
  assert.equal(res.state, 'done');
  const kids = (await picked(db, 'OSS-1', 'OSS-2'));
  assert.equal(kids.length, 2);
  assert.deepEqual(kids.map(bare).sort(), ['No security policy', 'Stale pull request 105']);
  assert.ok(kids.every(k => titleKeys(k.title).length === 1), 'each filed title carries one line key');
  assert.ok(kids.every(k => k.intent === 'open'), 'filed To Do: the owner\'s pick is approval, so it starts');
  assert.equal(reported.length, 1);
  // The same answer read again files nothing more.
  await go();
  assert.equal((await picked(db, 'OSS-1', 'OSS-2')).length, 2);
});

test('"None of these" files nothing and the ticket finishes', async () => {
  const { db, go } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, choice: NONE, text: '' });
  const res = await go();
  assert.equal(res.state, 'done');
  assert.equal((await picked(db, 'OSS-1', 'OSS-2')).length, 0);
});

test('"Something else" with words files one ticket from those words', async () => {
  const { db, go } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  await go();
  answer(db, 'OSS-2', { round: db.openQuestion('OSS-2').round, choice: ELSE, text: 'Check the release notes too' });
  const res = await go();
  assert.equal(res.state, 'done');
  assert.deepEqual((await picked(db, 'OSS-1', 'OSS-2')).map(bare), ['Check the release notes too']);
});

test('picksOf reads labels in the choice or in the text, one or many, and ignores other words', () => {
  const q = { choices: [{ label: 'a-a' }, { label: 'b-b' }, { label: NONE }, { label: ELSE }] };
  assert.deepEqual(picksOf(q, { choice: 'a-a' }).keys, ['a-a']);
  assert.deepEqual(picksOf(q, { text: 'a-a; b-b' }).keys, ['a-a', 'b-b']);
  assert.deepEqual(picksOf(q, { text: 'A-A\nb-b' }).keys, ['a-a', 'b-b']);
  assert.deepEqual(picksOf(q, { choice: NONE, text: 'a-a' }).keys, []);
  assert.deepEqual(picksOf(q, { text: 'please do a-a maybe' }).keys, []);
});

// The repair of tickets that finished as Done with findings the owner never picked.
import { reopenForPicks } from '../src/picks.mjs';
async function finished() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Ensemble: full audit', parent: 'OSS-1', job: 'build', intent: 'open' });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  // The engine before this change: the make step ended with its result, and the ticket went done.
  db.setStep('OSS-2#1', 'build/make', 'done', { status: 'done', result: COMMENT, findings: FOUND });
  db.setStep('OSS-2#1', 'build/report', 'done', { commentCreate: { success: true } });
  db.moveRun('OSS-2#1', ['running'], 'done');
  db.upsertTicket({ id: 'OSS-2', source: 'test', intent: 'closed' });
  assert.equal(db.ticket('OSS-2').stage, 'done');
  return db;
}

const take = (db, id, more = {}) => reopenForPicks(db, id, { adapters: { tracker: local({ db }) }, ...more });

test('a done ticket with findings stays done: one new linked ticket asks the pick question', async () => {
  const db = await finished();
  const r = await take(db, 'OSS-2');
  assert.equal(r.added, true);
  assert.equal(r.findings, 4);
  assert.equal(db.ticket('OSS-2').stage, 'done');
  assert.notEqual(r.ticket, 'OSS-2');
  assert.equal(db.ticket(r.ticket).stage, 'waiting');
  assert.equal(db.openQuestion(r.ticket).body.choices.length, 6);
});

test('taking a ticket back twice makes one question', async () => {
  const db = await finished();
  const r = await take(db, 'OSS-2');
  const again = await take(db, 'OSS-2');
  assert.equal(again.added, false);
  assert.equal(db.entries(r.ticket, 'question').length, 1);
});

test('a done ticket with no findings is left done', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-3', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'OSS-3#1', ticket: 'OSS-3', job: 'build' });
  db.setStep('OSS-3#1', 'build/make', 'done', { status: 'done', result: 'Built it' });
  db.moveRun('OSS-3#1', ['running'], 'done');
  db.upsertTicket({ id: 'OSS-3', source: 'test', intent: 'closed' });
  assert.equal((await take(db, 'OSS-3')).added, false);
  assert.equal(db.ticket('OSS-3').stage, 'done');
});

test('an answer to a taken-up pick question files its picks and the run ends done', async () => {
  const db = await finished();
  const r = await take(db, 'OSS-2');
  answer(db, r.ticket, { round: r.round, text: 'no-security-policy' });
  const adapters = { tracker: local({ db }) };
  const AUDIT_RB = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
  const res = await runJob(db, { run: r.run, runbook: AUDIT_RB, ticket: db.ticket(r.ticket), adapters: { ...adapters, agent: { run: async () => { throw new Error('the agent must not run again'); } } }, code: { report: () => { throw new Error('the report must not run again'); } } });
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual((await picked(db, 'OSS-1', 'OSS-2')).map(bare).filter(x => x !== db.ticket(r.ticket).title), ['No security policy']);
});

test('free-form numbered lists in the words of a result are not read', () => {
  assert.deepEqual(findingsOf({ result: 'Full audit done. Findings to pick (CI 72 s): 1) Skip the release cleanly. Current: it fails. 2) Reject a bad value. Current: it is read.' }), []);
  assert.deepEqual(findingsOf({ result: 'Audit.\n\n1. **Publish the site** (small)\n   Current: by hand.\n\n2. **Refuse plain keys** (small)\n   Current: sent.' }), []);
});

test('findings given to the repair are used when the last run holds none', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-9', source: 'test', job: 'build', intent: 'open' });
  db.startRun({ id: 'OSS-9#1', ticket: 'OSS-9', job: 'build' });
  db.setStep('OSS-9#1', 'build/make', 'done', { status: 'done', result: 'Audit done, see the report.' });
  db.moveRun('OSS-9#1', ['running'], 'done');
  db.upsertTicket({ id: 'OSS-9', source: 'test', intent: 'closed' });
  assert.equal((await take(db, 'OSS-9')).added, false);
  const r = await take(db, 'OSS-9', { findings: [{ key: 'a-b', title: 'A', problem: 'It breaks' }] });
  assert.equal(r.added, true);
  assert.equal(db.openQuestion(r.ticket).body.choices[0].label, 'A');
});

// The lost audits: the result held a numbered "1. Title. Current: ..." list after "Findings for the owner to pick:", the strict
// reader found none, and the ticket went to done with no question.
const NUMBERED_FOUND = [{ key: 'run-ci-as-one-job', title: 'Run CI as one job', problem: 'Current: six jobs each start a runner. Result: six billed minutes. Expected: one job.' }, { key: 'remove-the-lint-job', title: 'Remove the lint job', problem: 'Current: it checks nothing. Result: one billed minute. Expected: no lint job.' }];
const NUMBERED = 'CI now: 25 s. Findings for the owner to pick:\n1. Run CI as one job. Current: six jobs each start a runner. Result: six billed minutes. Expected: one job.\n2. Remove the lint job. Current: it checks nothing. Result: one billed minute. Expected: no lint job.\nNo finding: no shards to balance. Nothing filed: waiting for the owner\'s pick.';

test('an audit-pick job whose result lists findings asks the owner and never goes to done', async () => {
  const { db, go, reported } = setup({ status: 'done', result: NUMBERED, findings: NUMBERED_FOUND });
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  const q = db.openQuestion('OSS-2');
  assert.ok(q, 'a pick question is open');
  assert.equal(q.body.picks.length, 2);
  assert.equal(reported.length, 0);
  assert.notEqual(db.ticket('OSS-2').stage, 'done');
});

test('an audit-pick job that ends with no readable findings and no "no findings" fails and never goes to done', async () => {
  const { db, go, reported } = setup({ status: 'done', result: 'I looked at the CI and it is slow in places; see the repository for details.' });
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.match(res.error, /no question for the owner/);
  assert.equal(db.openQuestion('OSS-2'), null);
  assert.equal(reported.length, 0);
  assert.notEqual(db.ticket('OSS-2').stage, 'done');
});

test('an audit-pick job with one numbered finding among "No finding:" lines is not read as no findings', async () => {
  const { go, db } = setup({ status: 'done', result: 'Findings: 1. Remove the lint job. Current: it checks nothing. No finding: no shards.' });
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.equal(db.openQuestion('OSS-2'), null);
});

test('a build job with no pick role and an unreadable numbered result still finishes', async () => {
  const { db, go, reported } = setup({ status: 'done', result: NUMBERED });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Ensemble: build', parent: 'OSS-1', job: 'build', intent: 'open', labels: [] });
  const res = await go();
  assert.equal(res.state, 'done');
  assert.equal(reported.length, 1);
});

test('an audit-pick job that finds nothing records a plain "No findings" note and finishes', async () => {
  const { db, go } = setup({ status: 'done', result: 'Full audit, no finding. CI median 20 s.', findings: [] });
  const res = await go();
  assert.equal(res.state, 'done');
  const n = db.entries('OSS-2', 'note').find(e => /^No findings\./.test(e.body.text ?? ''));
  assert.ok(n, 'the card can show why there was no question');
  assert.match(n.body.text, /CI median 20 s/);
});

// An audit changes nothing: after its pick (or with no findings) no push or pull request follows, so the outbound screen never reads
// its ticket title (OSS-1952 and OSS-1954 stopped on "Acme" and "Ensemble" in the title, and "Remove the lines" could not remove a title).
test('an audit-pick job never reaches the push and the pull request, so a private word in its title stops nothing', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Acme: CI audit', parent: 'OSS-1', job: 'build', intent: 'open', labels: ['role:audit-pick'] });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const called = [];
  const rb = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'push' }, { id: 'pr', kind: 'code', run: 'pr' }] };
  const { builtins } = await import('../src/steps.mjs');
  const real = builtins({ tracker: local({ db }), github: { push: async () => { called.push('push'); return 'b'; }, openPr: async () => { called.push('pr'); return 'x'; } } }).code;
  const adapters = { agent: { run: async () => ({ status: 'done', result: 'Full audit, no finding.', findings: [] }) }, tracker: local({ db }) };
  const res = await runJob(db, { run: 'OSS-2#1', runbook: rb, ticket: db.ticket('OSS-2'), adapters, code: { push: real['github.push'], pr: real['github.pr.open'] } });
  assert.equal(res.state, 'done');
  assert.deepEqual(called, []);
});

// Every runbook, not only the audit: a run whose ticket has a pick role, or whose runbook says `asks`, never ends with
// nothing to ask and no word on why.
const setupWith = (out, labels, runbook) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Site look', parent: 'OSS-1', job: 'build', intent: 'open', labels });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const adapters = { agent: { run: async () => out }, tracker: local({ db }) };
  return { db, go: () => runJob(db, { run: 'OSS-2#1', runbook, ticket: db.ticket('OSS-2'), adapters, code: { report: () => 'r' } }) };
};

test('an owner-review job that ends with nothing to ask finishes and records why it asked nothing', async () => {
  const { db, go } = setupWith({ status: 'done', result: 'Built the page; the look is yours to see.' }, ['role:owner-review'], AUDIT);
  assert.equal((await go()).state, 'done');
  assert.match(db.entries('OSS-2', 'note').find(e => /^Ended with no question/.test(e.body.text ?? ''))?.body.text ?? '', /owner-review/);
});

test('a runbook that says asks fails an unreadable result, whatever its id', async () => {
  const { db, go } = setupWith({ status: 'done', result: 'Looked at it; all fine, nothing more to say.' }, [], { ...AUDIT, id: 'design', asks: true });
  const res = await go();
  assert.equal(res.state, 'failed');
  assert.match(res.error, /no question for the owner/);
  assert.notEqual(db.ticket('OSS-2').stage, 'done');
});

test('a runbook that says asks puts numbered findings to the owner', async () => {
  const { db, go } = setupWith({ status: 'done', result: NUMBERED, findings: NUMBERED_FOUND }, [], { ...AUDIT, id: 'design', asks: true });
  assert.equal((await go()).state, 'waiting');
  assert.equal(db.openQuestion('OSS-2').body.picks.length, 2);
});

test('picks answered after the run that asked them was withdrawn are filed by the next run, with no new agent session', async () => {
  let sessions = 0;
  const { db } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  const adapters = { agent: { run: async () => { sessions++; return { status: 'done', result: COMMENT, findings: FOUND }; } }, tracker: local({ db }) };
  const code = { report: () => 'reported' };
  await runJob(db, { run: 'OSS-2#1', runbook: AUDIT, ticket: db.ticket('OSS-2'), adapters, code });
  assert.equal(sessions, 1);
  // The order changed: the run that holds the question is withdrawn, and the owner answers later.
  db.moveRun('OSS-2#1', ['running', 'waiting'], 'cancelled', { reason: 'withdrawn' });
  const round = db.openQuestion('OSS-2').round;
  answer(db, 'OSS-2', { round, choice: null, text: 'no-security-policy, stale-pull-request-105' });
  db.startRun({ id: 'OSS-2#2', ticket: 'OSS-2', job: 'build' });
  const res = await runJob(db, { run: 'OSS-2#2', runbook: AUDIT, ticket: db.ticket('OSS-2'), adapters, code });
  assert.equal(res.state, 'done', res.error);
  assert.equal(sessions, 1, 'the answer is not handed to a new agent session');
  assert.deepEqual((await picked(db, 'OSS-1', 'OSS-2')).map(bare).sort(), ['No security policy', 'Stale pull request 105']);
});

test('a pick with words of his own is sent back, not filed, and the ticket stays open (OSS-2309)', async () => {
  const { db, go, reported } = setup({ status: 'done', result: COMMENT, findings: FOUND });
  await go();
  const first = db.openQuestion('OSS-2').round;
  answer(db, 'OSS-2', { round: first, choice: null, text: 'no-security-policy\nNever show me pictures of code; write the choices by outcome.' });
  const res = await go();
  assert.equal(res.state, 'waiting', res.error);
  assert.equal((await picked(db, 'OSS-1', 'OSS-2')).length, 0, 'the pick alone was not filed');
  assert.equal(reported.length, 0);
  assert.notEqual(db.ticket('OSS-2').stage, 'done');
  assert.notEqual(db.openQuestion('OSS-2')?.round, first, 'he is asked again');
});

test('picksOf reports the words that are not labels, none for a plain pick or "Something else"', () => {
  const q = { choices: [{ label: 'A thing' }, { label: NONE }, { label: ELSE }], picks: [{ key: 'a-thing', label: 'A thing' }] };
  assert.equal(picksOf(q, { text: 'A thing' }).words, '');
  assert.equal(picksOf(q, { text: 'a-thing' }).words, '');
  assert.match(picksOf(q, { choice: 'A thing', text: 'Write it by outcome' }).words, /by outcome/);
  assert.equal(picksOf(q, { choice: ELSE, text: 'Check the notes too' }).words, '');
});
