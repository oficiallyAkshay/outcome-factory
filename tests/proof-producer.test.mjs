// Every Proof row names what produces its evidence: a ticket told to produce it, or a source the engine reads itself. A proof
// nothing would produce (a report on the outcome that no ticket posts) is refused when it is filed or written, and the live ones
// are asked about once, one question per outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { readRow, producerFault } from '../src/proof.mjs';
import { planErrors } from '../src/filing.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';
import { auditCalls, producerPassStep, PRODUCERS_KEY, DONE_KEY } from '../src/proof-audit.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { shapeFaults, holdsWork } from '../src/watch.mjs';
import { holdsNoWork } from '../src/stage.mjs';
import { holdReason } from '../src/router.mjs';
import { ask } from '../src/questions.mjs';

const T0 = Date.UTC(2026, 11, 19, 9);
const REPORT = 'Happen >= 1 before-and-after report; the report on this outcome; Clock every 5 minutes';
const fault = source => producerFault(readRow(`Happen >= 1 x; ${source}; Clock every 5 minutes`).proof);

test('an outcome whose proof is a report on this outcome, with no producing ticket, is refused when it is filed', () => {
  const plan = { title: 'Disk stays free', goal: 'The disk keeps free space.', lines: [`Real run reports\nProof: ${REPORT}`],
    children: [{ key: 'a', title: 'Free the disk', body: 'Free it.', done: ['It frees.'], repo: 'r' }] };
  const errors = planErrors(plan);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^\$\.lines\[0\]: the Proof row has no producer: the source "the report on this outcome" is posted on the outcome, and no ticket is named to post it: name the ticket/);
  const draft = `The disk keeps free space.\n\n## Done when\n\n- Real run reports\n      A real run reports before and after.\n      Proof: ${REPORT}\n`;
  assert.match(draftProblems(draft).join('\n'), /draft: line 1 Proof row has no producer: the source "the report on this outcome" is posted/);
  // Named, the ticket told to post it produces it; the draft check does not take its id for a later outcome's step.
  const named = draft.replace('the report on this outcome', 'the report OSS-2201 posts on this outcome');
  assert.deepEqual(draftProblems(named), []);
  assert.deepEqual(planErrors({ ...plan, lines: [`Real run reports\nProof: ${REPORT.replace('the report on', 'OSS-2201 posts the report on')}`] }), []);
});

test('a named ticket the engine does not know, or one that ended, produces nothing', () => {
  const tickets = { 'OSS-1': { id: 'OSS-1', stage: 'building', intent: 'open' }, 'OSS-2': { id: 'OSS-2', stage: 'done', intent: 'open' } };
  const ticketOf = id => tickets[id];
  const proof = id => readRow(`Happen >= 1 report; the report ${id} posts on this outcome; Clock every 5 minutes`).proof;
  assert.equal(producerFault(proof('OSS-1'), { ticketOf }), null);
  assert.match(producerFault(proof('OSS-2'), { ticketOf }), /OSS-2, which has ended/);
  assert.match(producerFault(proof('OSS-9'), { ticketOf }), /OSS-9, a ticket the engine does not know/);
  const plan = { title: 't', lines: [`Line\nProof: Happen >= 1 report; the report OSS-9 posts; Clock every 5 minutes`], children: [{ key: 'a', title: 'A', body: 'b', done: ['d'] }] };
  assert.match(planErrors(plan, { ticketOf }).join(), /OSS-9, a ticket the engine does not know/);
});

test('each kind of producer: the sources the engine reads pass, the ones nothing produces are refused', () => {
  // Read by the engine itself.
  for (const s of ['GitHub state of the README pull requests', 'the CI runs on main', 'PostHog signups', 'the live home page',
    'https://example.com/status', 'free space in the run log on the dev Mac', 'the output of `df -h` on the dev Mac', 'the file ~/x/report.json on the build Mac', 'npm downloads'])
    assert.equal(fault(s), null, s);
  // Nothing produces it.
  for (const [s, why] of [['the report on this outcome', /posted on the outcome/], ['a comment with the numbers', /posted on the outcome/],
    ['a before-and-after report from a real run', /names nothing that produces/], ['Sambandh daily report', /names nothing that produces/],
    ['the run log', /not the machine/], ['the output of `df -h`', /not the machine/], ['~/x/report.json', /not the machine/], ['a page comment on the ticket', /posted on the outcome/]])
    assert.match(fault(s), why, s);
});

test('the proof audit and the review never write a row nothing produces', () => {
  const lines = [{ line: 1, text: 'Real run reports' }];
  const [c] = auditCalls({ lines: [{ line: 1, call: 'proof', proof: REPORT, why: 'a person must look' }] }, lines);
  assert.equal(c.call, 'unsure');
  assert.match(c.why, /the Proof row it wrote has no producer: the source "the report on this outcome"/);
  const [ok] = auditCalls({ lines: [{ line: 1, call: 'proof', proof: REPORT.replace('the report on this outcome', 'free space in the run log on the dev Mac') }] }, lines);
  assert.equal(ok.call, 'proof');
  assert.match(shapeFaults({ lines: [{ line: 1, result: 'met', proofRow: REPORT }] })[0], /"proofRow" with no producer/);
});

test('live proof lines with no producer are asked about once, one question per outcome', async () => {
  const db = open(':memory:', { now: () => T0 });
  const out = (id, body) => db.upsertTicket({ id, source: 'local', job: 'review', intent: 'open', title: `Outcome ${id}`, body });
  out('P', `## Done when\n- Real run reports\n      Proof: ${REPORT}\n- Disk stays free\n      Proof: Hold >= 50 GB; 7 days; free space in the run log; Clock daily 09:00\n- Merged\n      Proof: Reach >= 1 PRs; 7 days; GitHub pull requests; Clock daily 09:00`);
  out('Q', '## Done when\n- Merged\n      Proof: Reach >= 1 PRs; 7 days; GitHub pull requests; Clock daily 09:00');
  out('H', `## Done when\n- Real run reports\n      Proof: ${REPORT}`);
  db.addEntry({ ticket: 'H', kind: 'question', round: 1, key: 'q:H:1', body: { text: 'Another question?', choices: [], suggestion: 's', evidence: 'e' } });
  const posted = [];
  const adapters = { tracker: { comment: async (id, text, key) => posted.push({ id, text, key }) } };
  const asked = await producerPassStep(db, adapters);
  assert.deepEqual(asked.map(a => [a.id, a.lines.map(l => l.line)]), [['P', [1, 2]]], 'Q has producers; H waits for its open question');
  const q = db.openQuestion('P');
  assert.equal(q.body.text, 'What produces the evidence of these 2 proof lines?');
  assert.match(q.body.body, /Line 1 \(Real run reports\): the source "the report on this outcome" is posted/);
  assert.match(q.body.body, /Line 2 \(Disk stays free\): .*not the machine/);
  assert.equal(posted.filter(p => p.id === 'P').length, 1);
  assert.equal(db.kv(PRODUCERS_KEY), null, 'the pass is not over while H is owed');
  assert.deepEqual(await producerPassStep(db, adapters), [], 'P is not asked twice');
  db.addEntry({ ticket: 'H', kind: 'answer', round: 1, key: 'a:H:1', body: { text: 'ok' } });
  assert.deepEqual((await producerPassStep(db, adapters)).map(a => a.id), ['H']);
  assert.equal(db.kv(PRODUCERS_KEY), '2');
  assert.deepEqual(await producerPassStep(db, adapters), [], 'the pass runs once');
});

test('the engine runs the pass on its tick once the proof audit is done, and not before', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'Outcome P', body: `## Done when\n- Real run reports\n      Proof: ${REPORT}` });
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 0 }], slots: 0, adapters: { tracker: local({ db }) } });
  await c.tick(); await c.settle();
  assert.equal(db.openQuestion('P'), null, 'no pass before the proof audit is done');
  db.kv(DONE_KEY, 'report');
  await c.tick(); await c.settle();
  assert.equal(db.openQuestion('P').body.text, 'What produces the evidence of this proof line?');
  assert.equal(db.kv(PRODUCERS_KEY), '1');
});

test('a command run, output, status or reply on a named machine is read there: it has a producer', () => {
  for (const s of ['read_state cswap_list run on the production Mac', 'swarmjanitor status on the production Mac', 'the probe reply on the dev Mac'])
    assert.equal(fault(s), null, s);
  assert.match(fault('a before-and-after report from a real run'), /names nothing that produces/);
});

test('a met proof line is never asked about: it needs no more evidence', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'M', source: 'local', job: 'review', intent: 'open', title: 'Outcome M', body: `## Done when\n- Real run reports\n      Proof: ${REPORT}` });
  db.judgeLines('M', null, [{ line: 1, state: 'met', value: 'ruled', evidence: 'e', method: 'm' }]);
  assert.deepEqual(await producerPassStep(db, {}), []);
  assert.equal(db.openQuestion('M'), null);
});

test('a producer question holds no work: the outcome\'s looks go on, and a newer question replaces it and owes it again', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'Outcome P', body: `## Done when\n- Real run reports\n      Proof: ${REPORT}` });
  await producerPassStep(db, {});
  const q = db.openQuestion('P');
  assert.equal(q.body.producers, true);
  assert.notEqual(db.ticket('P').stage, 'waiting', 'its stage is not waiting');
  assert.deepEqual(db.workQuestionIds(), []);
  assert.equal(holdsWork(db, 'P'), false);
  assert.equal(holdReason(db, db.ticket('P'))?.code === 'question', false);
  // One the engine asked before the mark is known by its title.
  assert.equal(holdsNoWork({ text: 'What produces the evidence of these 2 proof lines?' }), true);
  assert.equal(holdsNoWork({ text: 'Another question?' }), false);
  // A run's own question is never lost to it; the producer question is owed again.
  assert.equal(ask(db, 'P', { text: 'Keep or drop?', choices: [{ label: 'Keep', description: 'It stays.' }, { label: 'Drop', description: 'It goes.' }], suggestion: 'Keep', evidence: ['e'] }), 2);
  assert.equal(db.openQuestion('P').round, 2);
  assert.equal(db.kv(`${PRODUCERS_KEY}:P`), null);
  assert.equal(db.kv(PRODUCERS_KEY), null);
  assert.deepEqual(await producerPassStep(db, {}), [], 'owed while the newer question is open');
  db.addEntry({ ticket: 'P', kind: 'answer', round: 2, key: 'a:P:2', body: { choice: 'Keep' } });
  assert.deepEqual((await producerPassStep(db, {})).map(a => a.id), ['P']);
});
