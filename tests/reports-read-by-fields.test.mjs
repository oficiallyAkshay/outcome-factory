// What the engine asks, stores and files from a report comes from its fields (`gate`, `findings`, `leftOut`) and never from its words. Three reports
// of the shapes that needed patterns before are replayed with made-up names: a design review with a failed gate, a list of finished
// work and owner findings; a build with a "Not built:" sentence and a leftOut list; and a review whose open parts its plan holds.
// Each is then reworded in several ways: what is asked and filed does not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { missingOf } from '../src/build-findings.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const REVIEW = { id: 'review', steps: [{ id: 'children', kind: 'code', run: 'outcome.children' }, { id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

// Ways to word the same result: none of them may change what is filed.
const WORDINGS = [
  'Review of the board. New in this run: (1) a fixture; (2) a fault found and fixed. Gate: FAIL. Not built: the export. Still open: (1) the list; (2) the date.',
  'All done. Nothing is left. Gate: PASS. For the owner to pick: nothing.',
  '1. The list loads slowly. 2. The date is cut. Left out: everything. Needs your call.',
  '',
  'Gate fail gate pass gate: fail',
];

function world(make) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The board works', body: 'Goal\n\n## Done when\n- The board reads well\n- The export works', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Review of the board', parent: 'O-1', job: 'build', intent: 'open', repo: 'desk', line: 1 });
  const adapters = { agent: { run: async () => make() }, tracker: local({ db }) };
  const go = () => { db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' }); return runJob(db, { run: 'B-1#1', runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'reported' } }); };
  // What the run asked or filed, and what it stored on its ticket for the review.
  const stored = () => { const m = missingOf(db, 'B-1'); return [...m.missing.map(x => x.part), ...m.findings.map(f => f.title)].map(x => `stored:${x}`); };
  const made = () => [...db.children('O-1').filter(t => t.id !== 'B-1').map(t => `${t.kind ?? 'build'}:${t.title}`), ...stored()].sort();
  return { db, go, made };
}

// Replay 1: a design review. Two findings for the owner, one build finding, a list of what the run finished.
const FINDINGS = [
  { key: 'sample-draft', title: 'Remove the sample draft', problem: 'Current: Drafts shows a sample first. Result: the count is one too high. Expected: only real posts.', needsOwner: true, question: 'Should the desk fix this now?', decides: 'You decide, because it changes what your users see.', ifFix: 'One build ticket is filed and you see it fixed.', ifKeep: 'Nothing changes for you.', suggestion: 'Fix it' },
  { key: 'posted-count', title: 'Count a post once one platform has it', problem: 'Current: Posted shows 0. Result: a live post is hidden. Expected: Posted shows it.', needsOwner: true, question: 'Should the desk fix this now?', decides: 'You decide, because it changes what your users see.', ifFix: 'One build ticket is filed and you see it fixed.', ifKeep: 'Nothing changes for you.', suggestion: 'Fix it' },
  { key: 'slow-list', title: 'Load the list in pages', problem: 'Current: 2,000 rows load at once. Result: 4 s. Expected: 50 at a time.', needsOwner: false },
];
test('a design review with a failed gate asks the owner findings and stores the others for the review, whatever its words say', async () => {
  const seen = [];
  for (const result of WORDINGS) {
    const { go, made } = world(() => ({ status: 'done', result, gate: 'fail', finished: ['a fixture', 'a fault fixed'], findings: FINDINGS }));
    assert.equal((await go()).state, 'done');
    seen.push(made());
  }
  assert.equal(seen[0].length, 3);
  assert.equal(seen[0].filter(x => x.startsWith('gate:')).length, 2);
  assert.equal(seen[0].filter(x => x.startsWith('stored:')).length, 1);
  for (const m of seen) assert.deepEqual(m, seen[0]);
});

test('a gate field that says pass files nothing, whatever the words say', async () => {
  for (const result of WORDINGS) {
    const { go, made } = world(() => ({ status: 'done', result, gate: 'pass', findings: [] }));
    assert.equal((await go()).state, 'done');
    assert.deepEqual(made(), []);
  }
});

// Replay 2: a build with open work. Only its leftOut entries are stored for the review.
test('a build stores its leftOut entries and nothing from its words', async () => {
  const seen = [];
  for (const result of WORDINGS) {
    const { go, made } = world(() => ({ status: 'done', result, finished: ['the list'], leftOut: [{ part: 'the export of the board to a file', state: 'new', repo: 'desk' }, { part: 'the date column', ticket: 'T-9' }] }));
    assert.equal((await go()).state, 'done');
    seen.push(made());
  }
  assert.equal(seen[0].length, 1);
  assert.match(seen[0][0], /the export of the board to a file/);
  for (const m of seen) assert.deepEqual(m, seen[0]);
});

// Replay 3: a review. A part its plan holds by number files nothing of its own; a part no ticket holds goes back once.
test('a review files its plan and sends back a leftOut part that no ticket holds, whatever its words say', async () => {
  const FIX = { title: 'Keep the retry count across a restart', body: 'It resets.\n\nDone when\n- it holds', line: 1, repo: 'desk' };
  const lines = [{ line: 1, result: 'not met', value: 'reads 0', evidence: 'a restart' }];
  const runs = [];
  for (const result of WORDINGS) {
    const db = open(':memory:');
    let n = 0;
    const answers = [{ status: 'done', result, verdict: 'more', lines, tickets: [FIX], leftOut: [{ part: 'the retry count', plan: 1 }, { part: 'the old poll path' }] }];
    const adapters = { tracker: local({ db }), agent: { run: async () => answers[Math.min(n++, answers.length - 1)] } };
    const { code, waits } = builtins(adapters, { repos: ['desk'] });
    db.upsertTicket({ id: 'G', source: 's', title: 'Retries', job: 'review', intent: 'open', body: '## Done when\n- a retry survives a restart' });
    db.upsertTicket({ id: 'S1', source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'desk', line: 1, title: 'Count the retries' });
    db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
    const go = () => runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), adapters, code, waits, rules: { repos: ['desk'] } });
    assert.equal((await go()).redo, 'review');
    await go();
    runs.push([n, db.children('G').filter(t => t.id !== 'S1').map(t => t.title)]);
  }
  assert.equal(runs[0][0], 2, 'sent back once');
  for (const r of runs) assert.deepEqual(r, runs[0]);
});
