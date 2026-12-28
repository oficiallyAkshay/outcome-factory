// A review's findings are filed once, by its plan. The engine read a review's summary of what is left open as a build's part left
// undone and filed it at once, with no repository, before the review's plan filed the same work (live, 2026-12-22: the part's ticket
// asked the owner for a repository and said the outcome had closed). A review step files nothing from its summary text; a review whose
// plan leaves a named open part out goes back once to add it; a build keeps its rule (src/build-findings.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { leftOutParts, missingOf } from '../src/build-findings.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const OPEN = 'Line 1 is not met. I plan one fix ticket and one cleanup ticket.';
const PARTS = [{ part: 'the retry counter resets on a restart', plan: 1 }, { part: 'the dead poll path is still called', plan: 2 }];
const lines = [{ line: 1, result: 'not met', value: 'the counter reads 0 after a restart', evidence: 'a restart on the desk' }];
const FIX = { title: 'Keep the retry counter across a restart', body: 'The retry counter resets on a restart.\n\nDone when\n- it holds', line: 1, repo: 'desk' };
const CLEAN = { title: 'Remove the dead poll path', body: 'The dead poll path is still called.\n\nDone when\n- it is gone', line: 1, repo: 'phone' };

// An outcome with no repository of its own: the tickets on its line are in two.
function world(answers) {
  const db = open(':memory:');
  let n = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => answers[Math.min(n++, answers.length - 1)] } };
  const { code, waits } = builtins(adapters, { repos: ['desk', 'phone'] });
  db.upsertTicket({ id: 'G', source: 's', title: 'The desk retries', job: 'review', intent: 'open', body: '## Done when\n- a retry survives a restart' });
  db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'desk', line: 1, title: 'Count the retries' });
  db.upsertTicket({ id: 'S2', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'phone', line: 1, title: 'Show the retries' });
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  const go = () => runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), adapters, code, waits, rules: { repos: ['desk', 'phone'] } });
  const filed = () => db.children('G').filter(t => !['S1', 'S2'].includes(t.id));
  return { db, go, filed, calls: () => n };
}

test('a review whose summary names an open part its plan covers files each part once, with its repository and no question', async () => {
  const { db, go, filed, calls } = world([{ status: 'done', result: OPEN, leftOut: PARTS, verdict: 'more', lines, tickets: [FIX, CLEAN] }]);
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 1, 'the review is not sent back to build its open part');
  assert.deepEqual(filed().map(t => t.title).sort(), [FIX.title, CLEAN.title].sort(), 'only the plan\'s tickets, each once');
  assert.ok(!filed().some(t => /left undone/i.test(`${t.title} ${t.body}`)), 'no left-undone ticket from the summary');
  assert.deepEqual(filed().map(t => t.repo).sort(), ['desk', 'phone'], 'each has its repository');
  for (const t of [db.ticket('G'), ...filed()]) assert.equal(db.openQuestion(t.id), null, `${t.id} asks the owner nothing`);
  assert.equal(db.entries('G', 'instruction').length, 0);
});

test('a review that names an open part its plan leaves out goes back once with that part named, then files it by its plan', async () => {
  const { db, go, filed, calls } = world([
    { status: 'done', result: OPEN, leftOut: PARTS, verdict: 'more', lines, tickets: [FIX] },
    { status: 'done', result: OPEN, leftOut: PARTS, verdict: 'more', lines, tickets: [FIX, CLEAN] }]);
  const back = await go();
  assert.equal(back.redo, 'review', 'sent back to the review step');
  assert.equal(filed().length, 0, 'nothing is filed before the plan is whole');
  const sent = db.entries('G', 'instruction');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text, /dead poll path is still called/);
  assert.match(sent[0].body.text, /"repo"/);
  assert.doesNotMatch(sent[0].body.text, /retry counter/, 'the covered part is not named');
  assert.equal((await go()).state, 'done');
  assert.equal(calls(), 2);
  assert.deepEqual(filed().map(t => t.title).sort(), [FIX.title, CLEAN.title].sort());
});

test('a review that still leaves the part out after going back once is not sent back again: the part is noted on the outcome', async () => {
  const { db, go, filed, calls } = world([{ status: 'done', result: OPEN, leftOut: PARTS, verdict: 'more', lines, tickets: [FIX] }]);
  assert.equal((await go()).redo, 'review');
  assert.equal((await go()).state, 'done');
  assert.equal(calls(), 2, 'once, never a loop');
  assert.deepEqual(filed().map(t => t.title), [FIX.title]);
  assert.match(db.entries('G', 'note').find(e => e.key === 'open-part:G#1')?.body.text ?? '', /dead poll path/);
});

test('a build that leaves a part undone files nothing: the part waits for the review', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', title: 'The desk retries', job: 'review', intent: 'open', body: '## Done when\n- a retry survives a restart' });
  db.upsertTicket({ id: 'B', source: 's', title: 'Count the retries', parent: 'G', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  let n = 0;
  const adapters = { tracker: local({ db }), agent: { run: async () => (n++, { status: 'done', result: 'Built the counter.', leftOut: [{ part: 'the dead poll path is still called', state: 'new', repo: 'desk' }] }) } };
  db.startRun({ id: 'B#1', ticket: 'B', job: 'build' });
  const res = await runJob(db, { run: 'B#1', runbook: BUILD, ticket: db.ticket('B'), adapters, code: { report: () => 'reported' } });
  assert.equal(res.state, 'done', res.error);
  assert.equal(n, 2, 'sent back once to carry on');
  assert.deepEqual(db.children('G').map(t => t.id), ['B']);
  assert.deepEqual(missingOf(db, 'B').missing, [{ part: 'the dead poll path is still called', state: 'new', repo: 'desk' }]);
});

test('a part is held by the plan ticket its entry numbers or the open ticket it names, never by shared words; a review that asks or waits has none left out', () => {
  const r = { result: OPEN, leftOut: PARTS, verdict: 'more', tickets: [FIX, CLEAN] };
  assert.deepEqual(leftOutParts(r), []);
  assert.deepEqual(leftOutParts({ ...r, tickets: [] }), PARTS.map(p => p.part));
  assert.equal(leftOutParts({ ...r, verdict: 'met', tickets: undefined }).length, 2);
  assert.deepEqual(leftOutParts({ ...r, tickets: [FIX] }), ['the dead poll path is still called']);
  // The same words with no number: the plan ticket that says the same thing holds nothing.
  assert.deepEqual(leftOutParts({ ...r, leftOut: PARTS.map(p => p.part) }), PARTS.map(p => p.part));
  assert.deepEqual(leftOutParts({ result: 'Done.', leftOut: [{ part: 'what T-7 shows', ticket: 'T-7' }], verdict: 'files', files: [{ title: 'Fix', children: [{ title: 'Mend the page', body: 'See T-7.' }] }] }), []);
  assert.deepEqual(leftOutParts({ result: 'Done.', leftOut: [{ part: 'the page', plan: 1 }], verdict: 'files', files: [{ title: 'Fix', children: [{ title: 'Mend the page' }] }] }), []);
  assert.deepEqual(leftOutParts({ ...r, verdict: 'wait', tickets: [] }), []);
  assert.deepEqual(leftOutParts({ ...r, verdict: 'ask', tickets: [] }), []);
  assert.deepEqual(leftOutParts({ result: 'Every line is met.', leftOut: [], verdict: 'met' }), []);
});
