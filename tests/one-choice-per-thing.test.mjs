// The owner decides on each thing by itself (owner, 2026-12-09, twice): the engine refuses a question that bundles them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask, rewriteQuestion } from '../src/questions.mjs';
import { choiceFaults } from '../src/choice-rules.mjs';
import { planErrors } from '../src/filing.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

// The question the owner got, as asked.
const BAD = { need: { kind: 'ticket' }, text: 'Which of the eight Unpoll Gmail site faults do you want fixed?', choices: ['Fix all 8', 'Fix the numbers I name', 'Fix none'], suggestion: 'Fix all 8', evidence: ['a review'] };
const EIGHT = Array.from({ length: 8 }, (_, i) => ({ label: `Fault ${i + 1}`, description: `Part ${i + 1} of the page reads wrong today.`, image: 'data:image/png;base64,AA' }));
const GOOD = { ...BAD, multi: true, choices: [...EIGHT, { label: 'Fix none', description: 'The page stays as it is.' }], suggestion: 'Fault 1' };

test('the owner never gets a bundled question: ask refuses it and takes one choice for each thing, with its picture', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', job: 'build', intent: 'open' });
  assert.throws(() => ask(db, 'A', BAD), /bundles several things.*names 8 faults/);
  assert.equal(db.entries('A', 'question').length, 0);
  ask(db, 'A', GOOD);
  assert.equal(db.openQuestion('A').body.choices[0].image, 'data:image/png;base64,AA');
});

test('each way of bundling is refused', () => {
  const said = (text, choices, extra = {}) => choiceFaults({ text, choices, ...extra }).join('; ');
  for (const label of ['Fix all 8', 'Keep all eight faults', 'Fix all of them', 'Yes, fix them all', 'Fix the numbers I name', 'All of these'])
    assert.match(said('What next for the page?', [label, 'Something else']), /bundles/, label);
  assert.match(said('What next for the page?', ['Fix all', 'Fix none']), /bundles/);
  assert.match(said('I found 5 faults on the page. Should I fix them?', ['Yes', 'No']), /names 5 faults/);
  assert.match(said('Which of the 3 changes do you want?', ['The first', 'The second']), /names 3 changes/);
  assert.match(said('Which of the eight faults do you want fixed?', []), /names 8 faults/);
  assert.match(said('Which of the 2 faults do you want fixed?', [{ label: 'Logo', description: 'a' }, { label: 'Menu', description: 'b' }]), /set "multi"/);
  assert.match(said('Which colour?', ['Red', 'Blue', 'Green']), /no "description"/);
});

test('a real decision is not refused: yes or no, one of several ways, a count that is only told', () => {
  for (const [text, choices] of [
    ['Is the look a yes?', ['Yes', 'Fix it']],
    ['This change fixes 3 bugs. Merge it?', ['Merge it', 'Do not merge']],
    ['The checks failed 3 times on one network fault. Run them again?', ['Yes', 'No']],
    ['Keep all 90 days of logs, or 30?', ['Keep all 90 days of logs', 'Keep 30 days']],
    ['Delete all 3 old branches?', ['Delete all 3 branches', 'Keep them']],
    ['There are 2 fixes for this fault. Which do you want?', ['Rewrite it', 'Patch it']],
    ['Let these 4 lines go out?', ['Approve', 'Refuse']],
  ]) assert.deepEqual(choiceFaults({ text, choices }, { strict: true }), [], text);
});

test('a rewrite that bundles the choices is refused with 400', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', job: 'build', intent: 'open' });
  const round = ask(db, 'A', GOOD);
  assert.throws(() => rewriteQuestion(db, 'A', { ...BAD, round }), { status: 400 });
});

const line = q => `RESULT: ${JSON.stringify({ status: 'blocked', result: q.text, choices: q.choices, suggestion: q.suggestion, evidence: q.evidence, ...(q.multi ? { multi: true } : {}) })}`;

async function build(replies) {
  const db = open();
  const seen = [];
  const base = cliAgent({ preset: 'codex', run: async () => line(replies[Math.min(seen.length, replies.length) - 1]) });
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return base.run(ctx); } };
  const runbook = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent }, policy: { unknownTries: 0 } }); // one session's asks: no reruns of a break with no cause found
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'L-1', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  return { db, seen };
}

test('a blocked agent that bundles is asked again, and its multi question reaches the owner', async () => {
  const { db, seen } = await build([BAD, GOOD]);
  assert.equal(seen.length, 2);
  assert.match(seen[1].join('\n'), /refused your question.*bundles several things/);
  assert.equal(db.entries('L-1', 'question').length, 1);
  assert.equal(db.openQuestion('L-1').body.multi, true);
  assert.equal(db.openQuestion('L-1').body.choices.length, 9);
});

test('a blocked agent that bundles twice fails the step: the owner never gets the bundled question, and is asked nothing (the step is held with an alarm)', async () => {
  const { db, seen } = await build([BAD]);
  assert.equal(seen.length, 2);
  assert.equal(db.entries('L-1', 'question').length, 0, 'no question: a failure of no owner class is never asked');
  const alarms = db.alarms().filter(a => a.key.startsWith('engine:stuck:L-1:'));
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /refused twice/);
  assert.notEqual(db.ticket('L-1').stage, 'stopped');
});

test('a review that asks a bundled question is sent back, and its multi question reaches the owner', async () => {
  const db = open(':memory:');
  const seen = [];
  const agent = { run: async ctx => { seen.push(ctx.instructions ?? []); return { status: 'done', result: 'a call', verdict: 'ask', question: seen.length === 1 ? BAD : GOOD }; } };
  const adapters = { agent };
  const { code, waits } = builtins(adapters);
  const review = { id: 'review', steps: [{ id: 'review', kind: 'agent', index: '/review.md' }, { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks: { review }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  for (let i = 0; i < 6 && !db.openQuestion('G'); i++) { await c.tick(); await c.settle(); }
  assert.match(seen[1].join('\n'), /refused your question/);
  assert.equal(db.openQuestion('G').body.multi, true);
});

test('a filing plan may ask with one described, pictured choice for each thing', () => {
  const plan = { title: 'Fix the page', goal: 'The page reads right', lines: ['It reads right'], children: [{ title: 'Fix the menu', body: 'b', done: ['It opens'] }],
    ask: { text: 'Which parts do you want?', multi: true, choices: EIGHT, suggestion: 'Fault 1', evidence: ['a review'] } };
  assert.deepEqual(planErrors(plan), []);
});
