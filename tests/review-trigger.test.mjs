// What starts an outcome review, and what keeps it from starting too early or never. The review is the head ticket's own job:
// it starts when no work under it is open, no blocker is open, and no question waits on it. Plain code decides, on each tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { isReady } from './fixtures/router-view.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { answer } from '../src/questions.mjs';
import { reopenForPicks, findingsOf, pickQuestion } from '../src/picks.mjs';
import { runJob } from '../src/runner.mjs';
import { settle } from './fixtures/conductor-review.mjs';
import { withKey } from '../src/stage.mjs';
import { filed, isSession } from './fixtures/filed.mjs';
import { countProofs } from '../src/proof-read.mjs';
import { typedProof } from './fixtures/proof.mjs';
const bare = t => withKey(t); // a filed title carries its line's key; these asserts read the words

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', asks: true, steps: [{ id: 'make', kind: 'agent', index: '/build.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 4 }];
const FOUND = [{ key: 'a-first', title: 'a-first', problem: 'the first thing is wrong.' }, { key: 'b-second', title: 'b-second', problem: 'the second thing is wrong.' }];
const FINDINGS = 'Audit done. Two findings for the owner to pick: (1) a-first: the first thing is wrong. (2) b-second: the second thing is wrong. Nothing filed until the owner picks.';

// ---- A closed child with an open question is open work ----------------------------------------------------------------
test('a child the tracker shows as Done but that still has an open question holds its outcome', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- all audits picked' });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1 }); // the tracker echo says Done
  assert.equal(isReady(db, db.ticket('G')), true, 'with no question the outcome may start its review');
  db.addEntry({ ticket: 'C', kind: 'question', round: 1, key: 'q:C:1', body: { text: 'Which?', choices: [], suggestion: 'a', evidence: 'e', class: 'other' } });
  assert.equal(db.ticket('C').stage, 'done', 'the stage still says done: the tracker owns the intent');
  assert.equal(isReady(db, db.ticket('G')), false, 'the open question is open work');
  answer(db, 'C', { round: 1, text: 'a' });
  assert.equal(isReady(db, db.ticket('G')), true, 'the answer frees the review');
});

// ---- The answer alone drives the review: no polling, only the events the engine itself listens to -------------------------
// The loop below ticks only when the database says 'event' (an event row, an answer, the end of a run), as bin/of.mjs does.
function eventLoop(db, c) {
  let ticking = false, again = false;
  const go = async () => {
    if (ticking) { again = true; return; }
    ticking = true;
    try { do { again = false; await c.tick(); } while (again); } finally { ticking = false; }
  };
  db.on('event', go);
  return go;
}
// A line's proof is its only judge (src/line-proof.mjs): the proof check read line 1 of outcome `id` met, so a met review closes it.
// The close gate takes only a reading made after the last ticket under the line was done, so the read comes a clock tick later.
async function provedMet(db, id, adapters) {
  const at = db.now();
  while (db.now() <= at) await new Promise(r => setTimeout(r, 1));
  db.setTypedProof(id, 1, typedProof());
  await countProofs(db, `${id}#proof-1`, db.ticket(id), { due: { proofs: [{ line: 1 }] }, read: { checkIns: [{ line: 1, value: 1 }] } }, adapters);
}
// An outcome from before lines got their own proof (src/line-proof.mjs), so the review judges its lines. Such a line holds a new review
// (src/legacy-hold.mjs), so the review run is open already, as one open when the hold came, which goes on.
const oldOutcome = (db, body) => {
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body });
  filed(db, 'G');
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review', lane: 'l', ttl: -1, runbook: REVIEW });
};
const until = async (f, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 15)); } return f(); };

function outcomeWorld(reviews) {
  const db = open(':memory:');
  const adapters = {
    tracker: local({ db }),
    agent: { run: async ({ ticket, step }) => {
      if (step.id === 'make') return { status: 'done', result: FINDINGS, findings: FOUND };
      reviews.push(ticket.id);
      return { status: 'done', result: 'every line met', verdict: 'met', lines: db.lines(ticket.id).map(l => ({ line: l.line, result: 'met', value: 'ok', evidence: 'e' })) };
    } },
  };
  const { code, waits } = builtins(adapters);
  code.report = () => 'reported';
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  return { db, c, adapters };
}

test('the last answer under an outcome starts its review by itself, and a second outcome above it follows', async () => {
  const reviews = [];
  const { db, c, adapters } = outcomeWorld(reviews);
  db.upsertTicket({ id: 'TOP', source: 's', job: 'review', intent: 'open', body: '## Done when\n- the middle is done' });
  db.upsertTicket({ id: 'MID', source: 's', parent: 'TOP', job: 'review', intent: 'open', line: 1, body: '## Done when\n- the audits are picked' });
  db.upsertTicket({ id: 'A1', source: 's', parent: 'MID', job: 'build', intent: 'open', line: 1 });
  db.upsertTicket({ id: 'A2', source: 's', parent: 'MID', job: 'build', intent: 'open', line: 1 });
  const go = eventLoop(db, c);
  await go();
  await until(() => db.openQuestion('A1') && db.openQuestion('A2'));
  assert.ok(db.openQuestion('A1') && db.openQuestion('A2'), 'both audits ask the owner');
  assert.deepEqual(reviews, [], 'no review while a question is open');
  answer(db, 'A1', { round: db.openQuestion('A1').round, choice: 'None of these', text: '' });
  await until(() => db.ticket('A1').stage === 'done');
  assert.deepEqual(reviews, [], 'one answer is not the last open work');
  answer(db, 'A2', { round: db.openQuestion('A2').round, choice: 'None of these', text: '' });
  // Each line's proof is its only judge (src/line-proof.mjs): its proof check reads it met once the work under it is done.
  await until(() => db.ticket('A2').stage === 'done');
  await provedMet(db, 'MID', adapters); await go();
  await until(() => db.ticket('MID').stage === 'done');
  await provedMet(db, 'TOP', adapters); await go();
  assert.ok(await until(() => db.ticket('TOP').stage === 'done'), 'MID reviewed, then TOP, with no more calls than the answers and the proof reads');
  // Each outcome is reviewed when its work is done (its line then waits for its proof) and once more when its proof read met: that
  // review closes it. Nothing else starts one.
  assert.deepEqual(reviews, ['MID', 'MID', 'TOP', 'TOP']);
  await c.settle();
});

test('an answer to the outcome review\'s own question starts the review again', async () => {
  const db = open(':memory:');
  let asked = 0;
  const adapters = { tracker: local({ db }), agent: { run: async ({ ticket }) => {
    asked++;
    return asked === 1 ? { status: 'done', result: 'a call for the owner', verdict: 'ask', question: { text: 'Keep going?', choices: ['Yes', 'No'], suggestion: 'Yes', evidence: ['e'] } }
      : { status: 'done', result: 'met', verdict: 'met', lines: db.lines(ticket.id).map(l => ({ line: l.line, result: 'met' })) };
  } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- it is done' });
  filed(db, 'G');
  await provedMet(db, 'G', adapters);
  eventLoop(db, c);
  await c.tick();
  await until(() => db.openQuestion('G'));
  assert.ok(db.openQuestion('G'));
  answer(db, 'G', { round: 1, choice: 'Yes' });
  assert.ok(await until(() => db.ticket('G').stage === 'done'));
  assert.equal(asked, 2);
  await c.settle();
});

// ---- A review that wants more work but names no ticket writes one from its own unmet lines -----------------------------
test('a "more" verdict with no ticket files one ticket for each line that is not met, and keeps the outcome open', async () => {
  const db = open(':memory:');
  let n = 0;
  const adapters = { tracker: local({ db }), agent: { run: async ({ ticket }) => {
    n++;
    if (n === 1) return { status: 'done', result: 'two lines are missing', verdict: 'more', lines: [{ line: 1, result: 'met', value: 'ok' }, { line: 2, result: 'not met', value: '0 of 3', evidence: 'no merged work' }, { line: 3, result: 'not met', value: 'none', evidence: 'page gives 404' }] };
    return { status: 'done', result: 'met', verdict: 'met', lines: db.lines(ticket.id).map(l => ({ line: l.line, result: 'met' })) };
  } } };
  const { code, waits } = builtins(adapters);
  code.report = () => 'r';
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] } }, code, waits, adapters });
  oldOutcome(db, '## Done when\n- first\n- second\n- third');
  await c.tick(); await c.settle();
  const kids = db.children('G').filter(k => !isSession(k));
  assert.equal(kids.length, 2, 'one ticket for each unmet line');
  assert.deepEqual(kids.map(k => k.line).sort(), [2, 3]);
  assert.match(kids.map(k => k.title).join('|'), /second/);
  assert.match(kids.find(k => k.line === 3).body, /page gives 404/, 'the ticket carries the evidence the review gave');
  assert.equal(db.runsOf('G').at(-1).state, 'done', 'the review run did not fail');
  assert.notEqual(db.ticket('G').stage, 'stopped');
  assert.equal(db.ticket('G').stage !== 'done', true);
});

test('a "more" verdict with every line met and no ticket asks the owner instead of failing the review, when the runbook has no redo', async () => {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: async ({ ticket }) => ({ status: 'done', result: 'I think more is needed but cannot say what', verdict: 'more', lines: db.lines(ticket.id).map(l => ({ line: l.line, result: 'met' })) }) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 4, runbooks: { review: REVIEW, build: BUILD }, code, waits, adapters });
  oldOutcome(db, '## Done when\n- first');
  await c.tick(); await c.settle();
  assert.ok(db.openQuestion('G'), 'the owner is asked');
  assert.match(db.openQuestion('G').body.body, /cannot say what/);
  assert.notEqual(db.ticket('G').stage, 'stopped');
});

// ---- A finished audit that has no review of picks yet, and one stopped at the outbound screen -------------------------------
function auditRun(db, id, parent, { state = 'done', makeOut = { status: 'done', result: FINDINGS, findings: FOUND } } = {}) {
  db.upsertTicket({ id, source: 's', parent, job: 'build', intent: 'open', line: 1 });
  db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
  db.setStep(`${id}#1`, 'build/make', 'done', makeOut);
  db.setStep(`${id}#1`, 'build/push', 'done', `of/${id}`);
  if (state === 'done') { db.setStep(`${id}#1`, 'build/report', 'done', {}); db.moveRun(`${id}#1`, ['running'], 'done'); db.upsertTicket({ id, source: 's', intent: 'closed' }); }
  else { db.setStep(`${id}#1`, 'build/pr', 'waiting', { asked: 1, question: 'screen', until: { kind: 'question', ticket: id, round: 1 } }); db.moveRun(`${id}#1`, ['running'], 'waiting'); }
}

test('an audit that stopped at the outbound screen after its findings is taken back for picks, and its run goes on after the answer', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- picked' });
  auditRun(db, 'A', 'G', { state: 'waiting' });
  assert.equal(db.ticket('A').stage, 'waiting');
  const r = await reopenForPicks(db, 'A', { adapters: { tracker: local({ db }) } });
  assert.equal(r.added, true, r.reason);
  assert.equal(db.openQuestion('A').body.choices.length, 4);
  assert.equal((await reopenForPicks(db, 'A')).added, false, 'a repeat changes nothing');
  assert.equal(db.entries('A', 'question').length, 1);
  answer(db, 'A', { round: r.round, text: 'a-first' });
  const adapters = { tracker: local({ db }), agent: { run: async () => { throw new Error('the audit must not run again'); } } };
  const FULL = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'push' }, { id: 'pr', kind: 'code', run: 'pr' }, { id: 'report', kind: 'code', run: 'report' }] };
  const never = () => { throw new Error('the pull request step must not run: the audit has nothing to open'); };
  const res = await runJob(db, { run: 'A#1', runbook: FULL, ticket: db.ticket('A'), adapters, code: { push: never, pr: never, report: () => 'reported' } });
  assert.equal(res.state, 'done', res.error);
  assert.equal(db.step('A#1', 'build/pr').output, 'no-change');
  await settle(db, adapters, {}, 'G');
  // The pick is a ticket under the conductor, on the line it serves, never a fixing outcome.
  assert.deepEqual(db.children('G').filter(t => db.entries(t.id, 'covers').length).map(t => bare(t.title)), ['A first']);
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? '')).length, 0);
});

// ---- Picks carry the line their audit serves ------------------------------------------------------------------------------
test('each pick is a ticket under the conductor, on the Done-when line its audit serves', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- every audit is picked\n- the picks are fixed' });
  auditRun(db, 'A', 'G');
  db.upsertTicket({ id: 'A', source: 's', line: 2 });
  const r = await reopenForPicks(db, 'A', { adapters: { tracker: local({ db }) } });
  answer(db, r.ticket, { round: r.round, text: 'a-first; b-second' });
  await runJob(db, { run: r.run, runbook: BUILD, ticket: db.ticket(r.ticket), adapters: { tracker: local({ db }), agent: { run: async () => { throw new Error('no'); } } }, code: { report: () => 'x' } });
  await settle(db, { tracker: local({ db }) }, {}, 'G');
  assert.equal(db.tickets().filter(t => /^Fix the findings of /.test(t.title ?? '')).length, 0, 'no fixing outcome');
  const fixes = db.children('G').filter(t => db.entries(t.id, 'covers').length);
  assert.deepEqual(fixes.map(p => p.line), [2, 2], 'each pick serves the line its audit serves');
});
