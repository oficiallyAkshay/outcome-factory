// Proofs have no deadline and are checked as often as their evidence can change (owner, 2026-12-19): a long window or a sparse
// check is refused at filing unless the row gives its reason, and one pass rewrites the live rows of every open outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { readRow, cadenceFault, producerFault, shortRow, lineState, PROOF_FORM, NEEDS_PROOF } from '../src/proof.mjs';
import { planErrors } from '../src/filing.mjs';
import { draftProblems } from '../scripts/check-filing.mjs';
import { auditCalls, cadencePassStep, CADENCE_KEY } from '../src/proof-audit.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { createController } from '../src/controller.mjs';
import { local } from '../adapters/tracker/local.mjs';

const T0 = Date.UTC(2026, 11, 19, 15);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const fault = row => cadenceFault(readRow(row).proof);

test('the instructions state the four rules, and their examples keep them', () => {
  assert.match(PROOF_FORM, /Happen and Reach have no deadline/);
  assert.match(PROOF_FORM, /at most 3 days/);
  assert.match(PROOF_FORM, /never daily by default/);
  assert.match(PROOF_FORM, /Prefer `Event <event-name>`/);
  assert.match(NEEDS_PROOF, /Happen and Reach have no deadline/);
  const examples = [...PROOF_FORM.matchAll(/`Proof: ([^`<]+)`/g)].map(m => m[1]);
  assert.equal(examples.length, 2);
  for (const row of examples) { assert.ok(readRow(row).proof, row); assert.equal(fault(row), null, row); assert.equal(producerFault(readRow(row).proof), null, row); }
});

test('a Hold or Match window over 3 days, or a check less often than every 6 hours, is refused unless the row gives a reason', () => {
  assert.match(fault('Hold >= 10 % free; 7 days; free space the df command reports on the dev Mac; Clock every 6 hours'), /window "7 days" is over 3 days/);
  assert.match(fault('Match = 1; 1 days; the config file on the dev Mac; Clock daily 04:00'), /less often than every 6 hours/);
  assert.match(fault('Happen >= 1 report; the report ABC-12 posts; Clock daily 04:00'), /less often than every 6 hours/);
  for (const ok of ['Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours',
    'Reach >= 15 merged PRs; GitHub pull requests; Event pr.merged',
    'Hold >= 10 % free; 2 weeks; free space the df command reports on the dev Mac; Clock daily 04:00; Why: the claim is about two weeks of steady use'])
    assert.equal(fault(ok), null, ok);
  assert.equal(readRow('Hold = 1; 2 weeks; x on the dev Mac; Clock daily 04:00; Why: weekly cycle; twice').proof.why, 'weekly cycle; twice');
  assert.match(readRow('Hold = 1; 2 weeks; x; Clock daily 04:00; Why:').reason, /Why part is empty/);
  // Filing: the plan check and the proof audit refuse it.
  const slow = 'Hold >= 10 % free; 7 days; free space the df command reports on the dev Mac; Clock daily 04:00';
  const plan = { title: 't', lines: [`Disk stays free\nProof: ${slow}`], children: [{ key: 'a', title: 'A', body: 'b', done: ['d'] }] };
  assert.match(planErrors(plan).join('\n'), /\$\.lines\[0\]: the Proof row the window "7 days" is over 3 days/);
  // The draft check and the review take a typed proof only, whose window always gives its reason (src/proof-write.mjs).
  assert.match(draftProblems(`Goal.\n\n## Done when\n\n- Disk stays free\n      Proof: ${slow}\n`).join('\n'), /line 1 holds a Proof row/);
  assert.match(shapeFaults({ lines: [{ line: 1, result: 'wait', next: 60, proofRow: slow }] }).join(), /"proofRow": a proof is a typed record/);
  assert.equal(auditCalls({ lines: [{ line: 1, call: 'proof', proof: slow }] }, [{ line: 1, text: 'Disk stays free' }])[0].call, 'unsure');
});

test('the rewrite follows the owner\'s table, and keeps a row that gives its reason', () => {
  assert.equal(shortRow('Happen >= 1 before-and-after report; 14 days; the report ABC-12 posts on this outcome; Clock daily 04:00'),
    'Happen >= 1 before-and-after report; the report ABC-12 posts on this outcome; Clock every 5 minutes');
  assert.equal(shortRow('Hold >= 10 % free; 7 days; free space the df command reports on the dev Mac; Clock daily 04:00'),
    'Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours');
  assert.equal(shortRow('Reach >= 15 merged PRs; 30 days; GitHub pull requests; Event pr.merged'), 'Reach >= 15 merged PRs; GitHub pull requests; Event pr.merged');
  assert.equal(shortRow('Happen >= 1 install; 7 days; the release on the production Mac; Clock every 15 minutes'), 'Happen >= 1 install; the release on the production Mac; Clock every 15 minutes');
  assert.equal(shortRow('Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours'), null, 'a row that keeps the rules is kept');
  assert.equal(shortRow('Hold >= 10 % free; 2 weeks; disk on the dev Mac; Clock daily 04:00; Why: two weeks of use'), null, 'a row with a reason is kept');
  assert.equal(shortRow('Keep = 1; x; y'), null, 'a row that cannot be read is left alone');
});

test('a Happen line closes on the first reading, and a line checked every 5 minutes is late after 6, not 35', () => {
  const spec = readRow('Happen >= 1 report; the report ABC-12 posts; Clock every 5 minutes').proof;
  assert.equal(spec.window, null);
  assert.equal(lineState(spec, [{ value: 1, made: T0 + 3 * DAY }], T0 + 3 * DAY, { since: T0 }).state, 'met', 'no deadline: met days later');
  assert.equal(lineState(spec, [], T0 + 5 * MIN + 59_000, { since: T0 }).state, 'needs proof');
  assert.equal(lineState(spec, [], T0 + 6 * MIN + 1, { since: T0 }).state, 'late');
});

test('the pass rewrites the live rows of every open outcome once, lists each change on its outcome, and keeps the readings', async () => {
  const db = open(':memory:', { now: () => T0 });
  const out = (id, body, extra = {}) => db.upsertTicket({ id, source: 'local', job: 'review', intent: 'open', title: `Outcome ${id}`, body, ...extra });
  out('P', '## Done when\n- Disk stays free [disk]\n      Proof: Hold >= 10 % free; 7 days; free space the df command reports on the dev Mac; Clock daily 04:00\n- Report posted [report]\n      Proof: Happen >= 1 report; 14 days; the report P-1 posts on this outcome; Clock daily 04:00\n- Code line');
  out('Q', '## Done when\n- Kept [kept]\n      Proof: Hold >= 1; 3 days; uptime on the dev Mac; Clock every 6 hours');
  out('D', '## Done when\n- Closed [closed]\n      Proof: Hold >= 1; 7 days; uptime on the dev Mac; Clock daily 04:00', { intent: 'closed' });
  db.addCheckIns('P', 1, [{ value: 40, made: T0 - HOUR }]);
  const posted = [];
  const done = await cadencePassStep(db, { tracker: { comment: async (id, text, key) => posted.push({ id, text, key }) } });
  assert.deepEqual(done.map(o => [o.id, o.changes.map(c => c.line)]), [['P', [1, 2]]]);
  assert.match(db.ticket('P').body, /Proof: Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours\n/);
  assert.match(db.ticket('P').body, /Proof: Happen >= 1 report; the report P-1 posts on this outcome; Clock every 5 minutes\n- Code line/);
  assert.match(db.ticket('D').body, /7 days/, 'a closed outcome is left alone');
  assert.deepEqual(db.lines('P').map(l => l.proof?.window?.count ?? null), [3, null, null]);
  assert.equal(db.checkIns('P', 1).length, 1, 'a new window and check keep the readings');
  assert.equal(db.lines('P')[0].next, null, 'the next look follows the new check');
  assert.deepEqual(posted.map(p => [p.id, p.key]), [['P', `${CADENCE_KEY}:P`]]);
  assert.match(posted[0].text, /\| 1 \| Disk stays free \| `Proof: Hold >= 10 % free; 7 days; .*` \| `Proof: Hold >= 10 % free; 3 days; .*Clock every 6 hours` \|/);
  assert.equal(db.kv(CADENCE_KEY), '2');
  assert.deepEqual(await cadencePassStep(db, {}), [], 'the pass runs once');
});

test('a changed source in the text keeps the readings as history, restarts the count and records the edit', () => {
  const db = open(':memory:', { now: () => T0 });
  const body = src => `## Done when\n- Disk stays free [disk]\n      Proof: Hold >= 10 % free; 3 days; ${src}; Clock every 6 hours`;
  db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'P', body: body('free space the df command reports on the dev Mac') });
  db.lines('P');
  db.addCheckIns('P', 1, [{ value: 40, made: T0 - HOUR }]);
  db.upsertTicket({ id: 'P', source: 'local', body: body('free disk space on the build Mac') });
  const [l] = db.lines('P');
  assert.equal(db.checkIns('P', 1).length, 1, 'no check-in is deleted');
  assert.equal(l.mark.from, T0, 'the count restarts after the source change');
  assert.deepEqual(l.edits.map(e => [e.by, e.changes.map(c => c.field)]), [['text', ['source']]]);
});

test('the engine tick runs the pass once', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'P', body: '## Done when\n- Report posted [report]\n      Proof: Happen >= 1 report; 14 days; the report P-1 posts on this outcome; Clock daily 04:00' });
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 0 }], slots: 0, adapters: { tracker: local({ db }) } });
  await c.tick(); await c.settle();
  assert.equal(db.kv(CADENCE_KEY), '1');
  assert.equal(db.lines('P')[0].proof.trigger.schedule.every, 5);
});
