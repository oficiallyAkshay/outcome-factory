// A review applies the owner's earlier answers in place of asking them again: a line his answer on the outcome or a ticket under
// it waived or dropped ends that way, names the answer, and reads waived or dropped in the report, never met.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { saveAgentReport, reportData } from '../src/report.mjs';
import { filed } from './fixtures/filed.mjs';

const BODY = lines => `Goal\n\n## Done when\n${lines.map(l => `- ${l}`).join('\n')}`;
const tracker = () => ({ name: 'fake', create: async t => ({ ...t, id: 'N-1' }) });

// An outcome with two lines, a finished child, and the owner's answers: on the child (round 1) and on the outcome (round 1).
// The child's round 2 was decided by the engine, not by him.
function setup() {
  const db = open(':memory:');
  // Old data (created: 0): its lines have no proof, the only lines a review settles (a line with a proof is the proof check's).
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal', created: 0, body: BODY(['Shots of each page', 'Old export kept']) });
  filed(db, 'G');
  const ask = (ticket, round, text, choice, decided) => {
    db.addEntry({ ticket, kind: 'question', round, key: `q:${ticket}:${round}`, body: { text } });
    if (decided) db.addEntry({ ticket, kind: 'decision', round, key: `decided:${ticket}:${round}`, body: { question: text, choice, why: 'undoable' } });
    db.addEntry({ ticket, kind: 'answer', round, key: `a:${ticket}:${round}`, body: { choice, text: '', ...(decided ? { note: 'decided by the engine' } : {}) } });
  };
  ask('G-s1', 1, 'Take screenshots of each page?', 'Skip screenshots');
  ask('G-s1', 2, 'Retry the capture?', 'Retry', true);
  ask('G', 1, 'Keep the old export?', 'Drop the line for now');
  const { code } = builtins({ tracker: tracker() });
  const apply = review => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  return { db, code, apply };
}

const settledReview = (first = { ticket: 'G-s1', round: 1 }) => ({ status: 'done', result: 'closed on his answers', verdict: 'met', lines: [
  { line: 1, result: 'waived', answer: first, evidence: 'He said: Skip screenshots' },
  { line: 2, result: 'dropped', answer: { ticket: 'G', round: 1 }, evidence: 'He said: Drop the line for now' }] });

test("a review whose open lines are all covered by the owner's earlier answers closes the outcome and asks nothing", async () => {
  const { db, code, apply } = setup();
  const children = await code['outcome.children']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: {} });
  const answers = children.find(c => c.kind === 'lines').answers;
  assert.deepEqual(answers.map(a => `${a.ticket}:${a.round}:${a.said}`), ['G:1:Drop the line for now', 'G-s1:1:Skip screenshots'], 'the review reads his answers, not the engine-decided one');
  const out = await apply(settledReview());
  assert.equal(out.verdict, 'met', 'the review closes the outcome (the runner ends it done on met)');
  assert.equal(db.openQuestion('G'), null, 'nothing was asked');
  assert.equal(db.entries('G', 'question').length, 1, 'no new question on the outcome');
  const [l1, l2] = db.lines('G');
  assert.deepEqual(l1.settled, { kind: 'waived', ticket: 'G-s1', round: 1 });
  assert.deepEqual(l2.settled, { kind: 'dropped', ticket: 'G', round: 1 });
  assert.match(l1.evidence, /^Waived by the owner's answer on G-s1, round 1/);
});

test('a waived line shows as waived in the report, never as met', async () => {
  const { db, apply } = setup();
  await apply(settledReview());
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed' }); // the report is written after the close
  db.refreshStage('G');
  const data = reportData(db, db.ticket('G'));
  assert.deepEqual(data.lines.map(l => l.state), ['waived', 'dropped'], 'the report agent reads waived and dropped');
  const report = { outcome: 'G', kind: 'full', at: '2026-12-22T12:00:00Z', achieved: 'Closed on his answers.', missed: [],
    changed: {}, impact: [{ label: 'Tickets done', value: 2, unit: 'tickets', source: { kind: 'engine', ref: 'G', metric: 'done' } }],
    lines: [{ line: 1, text: 'Shots of each page', state: 'met', evidence: 'Looks fine.' }, { line: 2, text: 'Old export kept', state: 'dropped', evidence: 'He dropped it on G, round 1.' }] };
  const out = saveAgentReport(db, { run: 'G#2', key: 'G#2:report', ticket: db.ticket('G'), outputs: { report: { report } }, step: { id: 'report' } });
  assert.equal(out.saved, true, JSON.stringify(out.errors));
  const saved = db.report('G').lines;
  assert.equal(saved[0].state, 'waived', 'a met the agent wrote for a waived line is set back to waived');
  assert.match(saved[0].evidence, /owner's answer on G-s1, round 1/, 'its evidence names the answer');
  assert.equal(saved[1].state, 'dropped');
  assert.equal(saved[1].evidence, 'He dropped it on G, round 1.', 'evidence that names the answer is kept');
});

test('a review that names an answer that does not exist, or one the engine gave, is refused', async () => {
  for (const answer of [{ ticket: 'G-s1', round: 9 }, { ticket: 'G-s1', round: 2 }, { ticket: 'X-1', round: 1 }]) {
    const { db, apply } = setup();
    db.upsertTicket({ id: 'X-1', source: 's', job: 'build', intent: 'open' });
    db.addEntry({ ticket: 'X-1', kind: 'answer', round: 1, key: 'a:X-1:1', body: { choice: 'Skip screenshots', text: '' } });
    await assert.rejects(apply(settledReview(answer)), e => /no answer of the owner/.test(e.reask), JSON.stringify(answer));
    assert.deepEqual(db.lines('G').map(l => l.state), ['open', 'open'], 'a refused review writes no line');
  }
});

test('a waived line with no answer named is a wrong shape', async () => {
  const { apply } = setup();
  await assert.rejects(apply({ verdict: 'met', lines: [{ line: 1, result: 'waived' }, { line: 2, result: 'met' }] }), e => /is waived with no "answer"/.test(e.reask));
});
