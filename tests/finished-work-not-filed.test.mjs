// A build's list of finished work is never filed as new tickets (src/picks.mjs looseFindings, src/runner.mjs, src/build-findings.mjs
// undoneParts). A report whose gate failed and that gives no `findings` list goes back once for its open items before any list in
// words is read; the reader of lists in words never takes a list of what the run made or fixed; and a "Not built:" sentence that
// only points to `leftOut` files no ticket of its own: the `leftOut` entries are filed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { findingsOf } from '../src/picks.mjs';
import { undoneParts } from '../src/build-findings.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
// The shape of a build's done report: a failed gate in words, a numbered list of what the run made, one open item, no findings list.
const MADE = 'Design review of the board page at 1440, 1000 and 390 px. New in this run: (1) a live-shape fixture of the board list, captured from the served page, with counts and ids only; (2) a fault found on the served page and fixed: the empty lane showed a stale count. Gate: FAIL-UNVERIFIED (no second reviewer). open: 1, at 390 px the top bar scrolls sideways. Tests: board-page 14/14.';
const OPEN = { key: 'top-bar-390', title: 'The top bar scrolls sideways at 390 px', problem: 'Current: at 390 px the top bar is wider than the screen. Result: the page scrolls sideways. Expected: the bar fits the screen.' };
// The shape of a build's done report that points to its leftOut list in a "Not built:" sentence.
const POINTS = 'Asked the 12 sites for their feed and stored 9 answers. Not built: the sites that gave no answer on the first day were asked again today and still gave none, so they are in leftOut. Tests: feeds 9/9.';
const LEFT = ['hand: ask the 3 sites that gave no answer for their feed address'];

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
  const { go, filed, back, calls } = setup(n => (n === 1 ? { status: 'done', result: MADE } : { status: 'done', result: MADE, findings: [OPEN] }));
  const res = await go('B-1#1');
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2, 'sent back once for the findings list');
  assert.match(back()[0], /open/, 'the send-back asks for open items only');
  assert.match(back()[0], /finished/);
  const kids = filed();
  assert.deepEqual(kids.map(t => t.title), [OPEN.title], 'only the open item is filed');
  assert.ok(!kids.some(t => /fixture|fault found/.test(`${t.title} ${t.body}`)), 'no ticket for a finished item');
});

test('a failed gate with no findings list goes back once before a list in words is read', async () => {
  // The words alone would read as two findings: the engine asks for the list first, and files what the list gives.
  const words = 'Review done. Gate: FAIL. 1. The list loads slowly. Current: 2,000 rows load at once. 2. The date is cut. Current: the year is missing.';
  const { go, filed, calls } = setup(n => (n === 1 ? { status: 'done', result: words } : { status: 'done', result: words, findings: [OPEN] }));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(calls(), 2, 'sent back once');
  assert.deepEqual(filed().map(t => t.title), [OPEN.title], 'the list is filed, never the words');
});

test('a report that keeps its list of finished work after the send-back files nothing from it and does not close', async () => {
  const { go, filed, calls } = setup(() => ({ status: 'done', result: MADE }));
  const res = await go('B-1#1');
  assert.equal(calls(), 2, 'sent back once');
  assert.equal(res.state, 'failed');
  assert.match(res.error, /gate failed/);
  assert.equal(filed().length, 0, 'no ticket for the finished items');
});

test('an empty findings list after the send-back closes the build with nothing filed', async () => {
  const { go, filed } = setup(n => (n === 1 ? { status: 'done', result: MADE } : { status: 'done', result: MADE, findings: [] }));
  assert.equal((await go('B-1#1')).state, 'done');
  assert.equal(filed().length, 0);
});

test('the reader of lists in words takes no list of finished work and no item that says it is fixed or added', () => {
  const loose = result => findingsOf({ status: 'done', result }, { loose: true }).map(f => f.title);
  assert.deepEqual(loose(MADE), [], 'a list introduced as new in this run');
  assert.deepEqual(loose('Done in this run: 1. The page loads in pages. 2. The date shows its year.'), []);
  assert.deepEqual(loose('What this run built: (1) the export button; (2) the progress bar.'), []);
  assert.deepEqual(loose('Review of the page. 1. The list loads slowly. Current: 2,000 rows. 2. The date was cut, and fixed in this run. 3. The export button is added now.'), ['The list loads slowly'], 'a fixed or added item is no finding');
  // A list of open items is still read, and one that follows a list of finished work is read too.
  assert.deepEqual(loose('Audit of the page. 1. The list loads slowly. Current: 2,000 rows. 2. The date is cut. Current: no year.'), ['The list loads slowly', 'The date is cut']);
  assert.deepEqual(loose('New in this run: (1) a fixture; (2) a helper. Still open: (1) The list loads slowly. Current: 2,000 rows. (2) The date is cut. Current: no year.'), ['The list loads slowly', 'The date is cut']);
});

test('a "Not built:" sentence that points to leftOut files no ticket of its own: the leftOut entries are filed', async () => {
  assert.deepEqual(undoneParts({ status: 'done', result: POINTS, leftOut: LEFT }), LEFT);
  // With no leftOut list the sentence is all there is: it stays a part, so the build is sent back for the list.
  assert.equal(undoneParts({ status: 'done', result: POINTS }).length, 1);
  const { go, filed } = setup(() => ({ status: 'done', result: POINTS, leftOut: LEFT }));
  assert.equal((await go('B-1#1')).state, 'done');
  const kids = filed();
  assert.equal(kids.length, 1, 'one ticket: the leftOut entry');
  assert.match(kids[0].title, /ask the 3 sites/);
  assert.ok(!kids.some(t => /still gave none/.test(`${t.title} ${t.body}`)), 'the sentence is filed nowhere');
});

test('a label a report only quotes names no undone part', () => {
  const said = result => undoneParts({ status: 'done', result });
  assert.deepEqual(said(`A 'Not built:' sentence that only points to leftOut is no part of its own when leftOut has entries; the entries are filed.`), []);
  assert.deepEqual(said('A "Still open:" list is read after a list of finished work. A `Left out:` label is read too.'), []);
  // A real label whose part opens with a quoted word is still a part.
  assert.deepEqual(said('Not built: "Export now" on the small screen.'), ['"Export now" on the small screen']);
});
