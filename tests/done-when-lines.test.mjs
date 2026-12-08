// An outcome's Done-when lines are kernel records: the tracker owns their text, the review owns their results.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';

const BODY = 'Ship the thing.\n\n## Done when\n- [ ] The page loads\n- [x] Ten people sign up (now 3)\n* The log is clean\n\n## Notes\n- not a line';

test('done-when lines are read from the ticket text as open records', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.text, l.state]),
    [[1, 'The page loads', 'open'], [2, 'Ten people sign up (now 3)', 'open'], [3, 'The log is clean', 'open']]);
  // A tick on the tracker is not a result: the line stays open.
  assert.equal(db.lines('G')[1].state, 'open');
});

test('a changed line text reopens only that line, and a dropped line is gone', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  db.judgeLines('G', 'r1', [{ line: 1, met: true, value: 'loads', evidence: 'opened it' }, { line: 3, met: true }]);
  db.upsertTicket({ id: 'G', source: 's', body: '## Done when\n- [x] The page loads\n- [ ] Twenty people sign up' });
  assert.deepEqual(db.lines('G').map(l => [l.line, l.text, l.state]), [[1, 'The page loads', 'met'], [2, 'Twenty people sign up', 'open']]);
});

const apply = (adapters = {}) => builtins(adapters).code['outcome.apply'];

test('the review records a verdict for each line with its value, evidence and run', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const review = { verdict: 'more', tickets: [{ title: 'Find more people' }],
    lines: [{ line: 1, met: true, value: 'loads in 1s', evidence: 'opened the page' }, { line: 2, met: false, value: '3' }, { line: 3, met: true }] };
  await apply()({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review }, step: {} });
  assert.deepEqual(db.lines('G').map(l => [l.state, l.value, l.evidence, l.run]),
    [['met', 'loads in 1s', 'opened the page', 'r1'], ['not met', '3', null, 'r1'], ['met', null, null, 'r1']]);
});

test('an outcome is met only when every line is met', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', body: BODY });
  const half = { verdict: 'met', lines: [{ line: 1, met: true }, { line: 2, met: false }] };
  await assert.rejects(apply()({ db, run: 'r1', ticket: db.ticket('G'), outputs: { review: half }, step: {} }), /lines 2, 3 are not met/);
  assert.equal(db.lines('G')[0].state, 'open'); // a refused review writes no line
  const all = { verdict: 'met', lines: [1, 2, 3].map(line => ({ line, met: true })) };
  assert.equal((await apply()({ db, run: 'r2', ticket: db.ticket('G'), outputs: { review: all }, step: {} })).verdict, 'met');
  assert.ok(db.lines('G').every(l => l.state === 'met' && l.run === 'r2'));
});
