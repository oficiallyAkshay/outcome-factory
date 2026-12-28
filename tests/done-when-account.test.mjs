// A done build accounts for each Done-when item of its ticket: met with evidence, or open in leftOut with its line (src/build-findings.mjs
// unaccountedLines). The replay is a result like the one of a build that closed done with most of its work open and an empty leftOut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { unaccountedLines, missingOf } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const BODY = 'Goal\n\n## Done when\n- Every scan is recorded\n- The clean-up has run';
const REPLAY = 'Recorded 5 of 12 scans. The clean-up has not started.';

function setup(results, body = BODY) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'Scans', body: 'Goal\n\n## Done when\n- A\n- B', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Record the scans', body, parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  let n = 0;
  const adapters = { agent: { run: async () => ({ status: 'done', ...results[Math.min(n++, results.length - 1)] }) }, tracker: local({ db }) };
  const go = id => { db.startRun({ id, ticket: 'B-1', job: 'build' }); return runJob(db, { run: id, runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'r' } }); };
  return { db, go, calls: () => n, filed: () => db.children('O-1').filter(t => t.id !== 'B-1') };
}

test('the numbers owed are read from the fields only', () => {
  const t = { body: BODY };
  assert.deepEqual(unaccountedLines(t, { status: 'done', result: REPLAY, leftOut: [] }), [1, 2], 'prose is never read');
  assert.deepEqual(unaccountedLines(t, { status: 'done', met: [{ line: 1, evidence: 'ran it' }], leftOut: [{ part: 'x', line: 2, state: 'new', repo: 'desk' }] }), []);
  assert.deepEqual(unaccountedLines(t, { status: 'done', met: [{ line: 1, evidence: ' ' }, { line: 2 }] }), [1, 2], 'a met item needs evidence');
  assert.deepEqual(unaccountedLines({ body: 'no list' }, { status: 'done', result: REPLAY }), [], 'no Done-when list owes none');
  assert.deepEqual(unaccountedLines(t, { status: 'blocked' }), []);
});

test('replay: a done result with an empty leftOut goes back naming both items, then each open one is filed', async () => {
  const { db, go, calls } = setup([
    { result: REPLAY, leftOut: [] },
    { result: REPLAY, met: [], leftOut: [{ part: 'Seven scans are not recorded', line: 1, state: 'new', repo: 'desk' }, { part: 'The clean-up has not started', line: 2, state: 'new', repo: 'desk' }] },
  ]);
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.ok(calls() >= 2, 'sent back for the missing items');
  assert.deepEqual(missingOf(db, 'B-1').missing.map(m => m.part), ['Seven scans are not recorded', 'The clean-up has not started'], 'both open items are kept for the review');
});

test('a build whose items are all met closes in one turn', async () => {
  const { go, calls, filed } = setup([{ result: 'Built both.', met: [{ line: 1, evidence: '12 of 12 scans listed' }, { line: 2, evidence: 'clean-up log read back' }], leftOut: [] }]);
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1);
  assert.equal(filed().length, 0);
});

test('a ticket with no Done-when list ends as before', async () => {
  const { go, calls } = setup([{ result: 'Built.', leftOut: [] }], 'Just do it');
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 1);
});

test('the step that only lands the work owes no second account of the items', async () => {
  const db = open(':memory:'), told = [];
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Record the scans', body: BODY, job: 'build', intent: 'open', repo: 'desk' });
  const met = [{ line: 1, evidence: '12 of 12 scans listed' }, { line: 2, evidence: 'clean-up log read back' }];
  const adapters = { tracker: local({ db }), agent: { run: async ({ step }) => { told.push(step.id); return { status: 'done', result: 'ok', leftOut: [], ...(step.id === 'make' && { met }) }; } } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'land', kind: 'agent', index: 'i.md', session: 'make', when: 'github.unlanded' }] };
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const res = await runJob(db, { run: 'B-1#1', runbook, ticket: db.ticket('B-1'), adapters, code: { 'github.unlanded': async () => true } });
  assert.equal(res.state, 'done', res.error);
  assert.deepEqual(told, ['make', 'land']);
});

test('the RESULT line keeps the account: met and the line of an open part reach the engine', () => {
  const met = [{ line: 1, evidence: 'read back' }], leftOut = [{ part: 'The clean-up has not started', line: 2, state: 'own' }];
  const out = parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'ok', met, leftOut })}`, { build: true });
  assert.deepEqual([out.met, out.leftOut], [met, leftOut]);
  assert.deepEqual(unaccountedLines({ body: BODY }, out), []);
});
