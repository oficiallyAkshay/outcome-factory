// A build's list of finished work is never filed as new tickets. The engine reads the fields of a result (`gate`, `findings`,
// `leftOut`) and nothing in its prose: a report whose gate field says fail and that gives no `findings` list goes back once for its
// open items, the words of `result` never decide what is filed, and a "Not built:" sentence files no ticket of its own: the
// `leftOut` entries are filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { findingsOf } from '../src/picks.mjs';
import { undoneEntries } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
// The shape of a build's done report: a numbered list of what the run made, one open item.
const MADE = 'Design review of the board page at 1440, 1000 and 390 px. New in this run: (1) a live-shape fixture of the board list, captured from the served page, with counts and ids only; (2) a fault found on the served page and fixed: the empty lane showed a stale count. One open item, at 390 px the top bar scrolls sideways. Tests: board-page 14/14.';
const OPEN = { key: 'top-bar-390', title: 'The top bar scrolls sideways at 390 px', problem: 'Current: at 390 px the top bar is wider than the screen. Result: the page scrolls sideways. Expected: the bar fits the screen.' };
// The shape of a build's done report that points to its leftOut list in a "Not built:" sentence.
const POINTS = 'Asked the 12 sites for their feed and stored 9 answers. Not built: the sites that gave no answer on the first day were asked again today and still gave none, so they are in leftOut. Tests: feeds 9/9.';
const LEFT = [{ part: 'hand: ask the 3 sites that gave no answer for their feed address', state: 'new', repo: 'desk' }];

function setup(make) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The board page works end to end', body: 'Goal\n\n## Done when\n- The board page reads well at every width', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Design review of the board page', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  let n = 0;
  const sent = [];
  const adapters = { agent: { run: async () => make(++n) }, tracker: local({ db }) };
  const go = id => { db.startRun({ id, ticket: 'B-1', job: 'build' }); return runJob(db, { run: id, runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'reported' } }); };
  const filed = () => db.children('O-1').filter(t => t.id !== 'B-1');
  const back = () => db.entries('B-1', 'instruction').map(e => e.body.text);
  return { db, go, filed, back, sent, calls: () => n };
}

test('a done report with a failed gate and a list of finished work: no ticket for the finished items, and the open item is asked for and filed', async () => {
  const { go, filed, back, calls } = setup(n => (n === 1 ? { status: 'done', result: MADE, gate: 'fail' } : { status: 'done', result: MADE, gate: 'fail', findings: [{ ...OPEN, needsOwner: false }] }));
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2, 'sent back once for the findings list');
  assert.match(back()[0], /open/, 'the send-back asks for open items only');
  assert.match(back()[0], /finished/);
  const kids = filed();
  assert.deepEqual(kids.map(t => t.title), [OPEN.title], 'only the open item is filed');
  assert.ok(!kids.some(t => /fixture|fault found/.test(`${t.title} ${t.body}`)), 'no ticket for a finished item');
});

test('a failed gate field with no findings list goes back once, and a list in words is never read', async () => {
  // The words alone would read as two findings: the engine asks for the list first, and files what the list gives.
  const words = 'Review done. Gate: FAIL. 1. The list loads slowly. Current: 2,000 rows load at once. 2. The date is cut. Current: the year is missing.';
  const { go, filed, calls } = setup(n => (n === 1 ? { status: 'done', result: words, gate: 'fail' } : { status: 'done', result: words, gate: 'fail', findings: [{ ...OPEN, needsOwner: false }] }));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 2, 'sent back once');
  assert.deepEqual(filed().map(t => t.title), [OPEN.title], 'the list is filed, never the words');
});

test('a report that keeps its list of finished work after the send-back files nothing from it and does not close', async () => {
  const { go, filed, calls } = setup(() => ({ status: 'done', result: MADE, gate: 'fail' }));
  const res = await go('B-1#1');
  assert.equal(calls(), 2, 'sent back once');
  assert.equal(res.state, 'failed');
  assert.match(res.error, /gate failed/);
  assert.equal(filed().length, 0, 'no ticket for the finished items');
});

test('an empty findings list after the send-back closes the build with nothing filed', async () => {
  const { go, filed } = setup(n => (n === 1 ? { status: 'done', result: MADE, gate: 'fail' } : { status: 'done', result: MADE, gate: 'pass', findings: [] }));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(filed().length, 0);
});

test('a result with the same fields files the same tickets however its prose is worded', async () => {
  const prose = [MADE, 'Gate: PASS. Everything is fixed. Not built: nothing.', 'Still open: (1) The list loads slowly. (2) The date is cut. For the owner to pick: both.', ''];
  const titles = [];
  for (const result of prose) {
    const { go, filed } = setup(() => ({ status: 'done', result, gate: 'fail', findings: [{ ...OPEN, needsOwner: false }] }));
    assert.equal((await go('B-1#1')).state, 'done');
    titles.push(filed().map(t => t.title));
  }
  for (const t of titles) assert.deepEqual(t, [OPEN.title]);
});

test('the reader of findings takes the findings list and nothing in the words', () => {
  assert.deepEqual(findingsOf({ status: 'done', result: MADE }), []);
  assert.deepEqual(findingsOf({ status: 'done', result: 'Done in this run: 1. The page loads in pages. 2. The date shows its year.' }), []);
  assert.deepEqual(findingsOf({ status: 'done', result: 'Audit. 1. The list loads slowly. Current: 2,000 rows.', findings: [OPEN] }).map(f => f.title), [OPEN.title]);
});

test('a leftOut entry files a ticket and the sentence that points to leftOut files none', async () => {
  assert.deepEqual(undoneEntries({ status: 'done', result: POINTS, leftOut: LEFT }).map(e => e.part), LEFT.map(e => e.part));
  assert.equal(undoneEntries({ status: 'done', result: POINTS }).length, 0, 'prose names no part');
  const { go, filed } = setup(() => ({ status: 'done', result: POINTS, leftOut: LEFT }));
  assert.equal((await go('B-1#1')).state, 'done');
  const kids = filed();
  assert.equal(kids.length, 1, 'one ticket: the leftOut entry');
  assert.match(kids[0].title, /ask the 3 sites/);
  assert.ok(!kids.some(t => /still gave none/.test(`${t.title} ${t.body}`)), 'the sentence is filed nowhere');
});

test('a label a report only quotes names no undone part', () => {
  const said = result => undoneEntries({ status: 'done', result });
  assert.deepEqual(said(`A 'Not built:' sentence that only points to leftOut.`), []);
  assert.deepEqual(said('Not built: "Export now" on the small screen.'), []);
});
