// The completion audit: a whole review may not say met on merged work without evidence from each audit group, a finding that fits
// no line adds one, and the next review reads the last audit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { typedProof } from './fixtures/proof.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const AUDIT = { reviewers: ['one helper, all groups'], checks: ['works', 'trusted', 'finished', 'lean', 'holds'].map(group => ({ group, lines: [1, 2], did: `ran the ${group} check`, result: 'clean' })) };
const MET = { status: 'done', result: 'the line holds', verdict: 'met', lines: [{ line: 1, result: 'met', value: 'yes', evidence: 'merged' }] };

// G has one line, one child outcome and a merged pull request below it, so it built something. Each run of the review takes the next answer.
// Line 1's proof is its only judge (src/line-proof.mjs): the proof check read it met, so a met review is the outcome's close.
async function world(...answers) {
  const db = open(':memory:'), seen = [];
  const adapters = { tracker: local({ db }), agent: { run: async a => { seen.push(a.outputs.children.find(c => c.kind === 'lines')); return parseResult(`RESULT: ${JSON.stringify(answers[Math.min(seen.length, answers.length) - 1])}`); } } }; // through the real parser, which drops unknown fields
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 4 }], slots: 4, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- first' });
  db.upsertTicket({ id: 'A', source: 's', parent: 'G', intent: 'closed', line: 1 });
  db.upsertTicket({ id: 'A1', source: 's', parent: 'A', intent: 'closed' });
  db.setTypedProof('G', 1, typedProof());
  await countProofs(db, 'G#proof-1', db.ticket('G'), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value: 1 }] } }, adapters);
  db.pr = run => (run === 'r-A1' ? 7 : null);
  const runsOf = db.runsOf;
  db.runsOf = id => (id === 'A1' ? [{ id: 'r-A1' }] : runsOf(id));
  return { db, seen, run: async () => { for (let i = 0; i < 3; i++) { await c.tick(); await c.settle(); } } };
}
const audits = db => db.entries('G', 'note').filter(e => e.key.startsWith('audit:'));

test('met on merged work with no audit goes back, and closes once every group has evidence', async () => {
  const { db, seen, run } = await world(MET, { ...MET, audit: AUDIT });
  await run();
  assert.equal(seen.length, 2, 'the first answer was sent back');
  assert.equal(db.ticket('G').stage, 'done');
  assert.equal(audits(db).length, 1);
});

test('an audit that skips a group never closes the outcome', async () => {
  const { db, run } = await world({ ...MET, audit: { ...AUDIT, checks: AUDIT.checks.slice(1) } });
  await run();
  assert.notEqual(db.ticket('G').stage, 'done');
});

test('an audit whose live checks skip a done line never closes the outcome', async () => {
  const { db, run } = await world({ ...MET, audit: { ...AUDIT, checks: AUDIT.checks.map(c => ({ ...c, lines: [] })) } });
  await run();
  assert.notEqual(db.ticket('G').stage, 'done');
});

test('a finding that fits no line adds one, files its ticket on it, and the next review reads the audit', async () => {
  const more = { status: 'done', result: 'one finding', verdict: 'more', audit: AUDIT, newLines: ['Stops are noticed\nYou hear when the watcher stops.'],
    lines: [...MET.lines, { line: 2, result: 'not met', value: 'no', evidence: 'run' }], tickets: [{ title: 'Alert on a stopped watcher', line: 2 }] };
  const { db, seen, run } = await world(more, { ...MET, audit: AUDIT });
  await run();
  assert.deepEqual(db.lines('G').map(l => l.text), ['first', 'Stops are noticed']);
  const made = db.children('G').find(k => k.id !== 'A');
  assert.equal(made.line, 2);
  db.upsertTicket({ id: made.id, source: made.source, intent: 'closed' });
  await run();
  assert.deepEqual(seen.at(-1).audit, AUDIT);
});

test('a met verdict refused as incomplete leaves no audit note for the next review', async () => {
  const partial = { ...MET, audit: { ...AUDIT, checks: AUDIT.checks.slice(1) } };
  const { db, seen, run } = await world(partial, partial);
  await run();
  assert.notEqual(db.ticket('G').stage, 'done');
  assert.equal(audits(db).length, 0, 'the refused audit is not kept');
  assert.equal(seen.at(-1).audit, undefined, 'the review sent back reads no partial audit');
});
