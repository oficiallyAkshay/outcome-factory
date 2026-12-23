// An audit files its own fixes and asks only an owner's call (src/picks.mjs pickGated, src/end-checks.mjs buildFindings).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';

const RB = { id: 'audit', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const ORDINARY = { key: 'stale-docs', title: 'Docs are stale', problem: 'Impact: readers follow a step that fails.', evidence: 'docs', needsOwner: false, done: ['The docs match the code.'] };
const CALL = { key: 'new-vendor', title: 'A paid vendor is needed', problem: 'Impact: the scan costs money each month.', evidence: 'ci', needsOwner: true, question: 'Should the desk fix this now?', decides: 'You decide, because it changes what your users see.', ifFix: 'One build ticket is filed and you see it fixed.', ifKeep: 'Nothing changes for you.', suggestion: 'Fix it', done: ['The owner chose.'] };

function setup(out) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'test', title: 'Conductor', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'OSS-2', source: 'test', title: 'Sample audit', parent: 'OSS-1', job: 'build', intent: 'open' });
  db.startRun({ id: 'OSS-2#1', ticket: 'OSS-2', job: 'build' });
  const adapters = { agent: { run: async () => out }, tracker: local({ db }) };
  return { db, go: () => runJob(db, { run: 'OSS-2#1', runbook: RB, ticket: db.ticket('OSS-2'), adapters, code: { report: () => 'ok' } }) };
}

test('an audit with only ordinary findings asks the owner nothing and files nothing itself', async () => {
  const { db, go } = setup({ status: 'done', result: 'One finding, filed by the audit.', gate: 'pass', findings: [ORDINARY] });
  assert.equal((await go()).state, 'done');
  assert.equal(db.openQuestion('OSS-2'), null);
  assert.deepEqual(db.children('OSS-1').filter(t => t.id !== 'OSS-2'), []);
});

test('an audit with one needsOwner finding asks one question about it and files no fix for the ordinary one', async () => {
  const { db, go } = setup({ status: 'done', result: 'Two findings.', gate: 'fail', findings: [ORDINARY, CALL] });
  await go();
  const asked = db.children('OSS-1').filter(t => t.id !== 'OSS-2');
  assert.equal(asked.length, 1);
  assert.match(asked[0].title, /A paid vendor is needed/);
  assert.equal(db.openQuestion(asked[0].id) !== null, true);
  assert.equal(db.openQuestion('OSS-2'), null);
});

test('no shipped instruction tells an audit to have the owner pick its findings', () => {
  const read = n => readFileSync(new URL(`../template/index/${n}.md`, import.meta.url), 'utf8');
  assert.doesNotMatch(read('audit'), /one question to pick|reads each finding as a choice/);
  assert.doesNotMatch(read('review'), /findings you picked from the <Audit>|an audit line never gets a proof/i);
  assert.match(read('review'), /Every fix the <Audit> audit filed is done and its proof is met, or it filed none\./);
});
