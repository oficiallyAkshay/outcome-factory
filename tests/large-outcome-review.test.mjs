// An outcome with many child tickets is reviewed and applied to the end: the list of its children reaches the reviewer and the
// apply step whole, and no step reads a cut output as if it were whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';

const INDEX = join(dirname(fileURLToPath(import.meta.url)), '..', 'template', 'index', 'review.md');
const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: INDEX },
  { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const KIDS = 400;
const idOf = i => `KID-${String(i).padStart(4, '0')}`;

// An outcome with `n` closed child tickets, each with a title as long as a real one.
function outcome(db, n = KIDS) {
  db.upsertTicket({ id: 'G', source: 's', title: 'A large outcome', job: 'review', intent: 'open' });
  for (let i = 1; i <= n; i++) db.upsertTicket({ id: idOf(i), source: 's', parent: 'G', job: 'build', title: `Child ticket ${i}: ${'a made-up piece of work '.repeat(4)}`, intent: 'closed' });
}

async function drive(c, db, id, until, max = 12) {
  for (let i = 0; i < max && !until(db.ticket(id)); i++) { await c.tick(); await c.settle(); }
}

// What a cut output looked like when an older engine saved it.
const cutRow = whole => { const json = JSON.stringify(whole); return { truncated: true, bytes: Buffer.byteLength(json), head: json.slice(0, DEFAULT_POLICY.outputCap) }; };

test('an outcome with 400 child tickets is reviewed and applied to the end, and its reviewer sees every child ticket', async () => {
  const db = open(':memory:');
  outcome(db);
  const prompts = [];
  const run = async (cmd, args, { input }) => { prompts.push(input); return 'RESULT: {"status":"done","result":"every line met","verdict":"met"}'; };
  const adapters = { agent: cliAgent({ preset: 'codex', run }), tracker: { name: 'fake' } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  await drive(c, db, 'G', t => t.stage === 'done');
  const steps = Object.fromEntries(db.runSteps(db.runsOf('G')[0].id).map(s => [s.id, s]));
  assert.deepEqual(steps['review/apply'], { ...steps['review/apply'], state: 'done' }, JSON.stringify(steps['review/apply']?.output));
  assert.equal(db.ticket('G').stage, 'done', 'the outcome closed');
  // The saved list is whole, and longer than the cap that cut it before.
  const saved = steps['review/children'].output;
  assert.ok(JSON.stringify(saved).length > DEFAULT_POLICY.outputCap, 'the list is longer than the cap');
  assert.equal(saved.filter(k => k.kind !== 'lines' && k.kind !== 'outcome').length, KIDS);
  // The reviewer's prompt holds the whole list, as data that parses, beside its whole instructions.
  assert.equal(prompts.length, 1);
  const sent = JSON.parse(prompts[0].match(/^Earlier step outputs: (.*)$/m)[1]);
  assert.deepEqual(sent.children.map(k => k.id), Array.from({ length: KIDS }, (_, i) => idOf(i + 1)));
  assert.ok(sent.children.every(k => k.title && k.stage), 'each child ticket has its title and stage');
});

test('a review of 400 child tickets that wants more work files its ticket', async () => {
  const db = open(':memory:');
  outcome(db);
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  const made = [];
  const tracker = { name: 'fake', create: async ({ title, parent, blockers }) => { const t = { id: `N-${made.length + 1}`, title, parent, blockers, job: 'build', outcome: parent }; made.push(t); return t; } };
  const agent = { run: async () => ({ status: 'done', result: 'one piece is left', verdict: 'more', tickets: [{ title: 'Build the piece that is left' }] }) };
  const adapters = { agent, tracker };
  const { code, waits } = builtins(adapters);
  const res = await runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), code, waits, adapters });
  assert.equal(res.state, 'done', JSON.stringify(res).slice(0, 600));
  assert.deepEqual(made.map(t => t.title), ['Build the piece that is left']);
});

test('a review whose child list an older engine saved cut reads the list again and applies to the end', async () => {
  const db = open(':memory:');
  outcome(db);
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  let seen;
  const agent = { run: async ({ outputs }) => { seen = outputs.children; return { status: 'done', result: 'every line met', verdict: 'met' }; } };
  const adapters = { agent, tracker: { name: 'fake' } };
  const { code, waits } = builtins(adapters);
  const whole = await code['outcome.children']({ db, ticket: db.ticket('G') });
  db.setStep('G#1', 'review/children', 'done', cutRow(whole));
  const res = await runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), code, waits, adapters });
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.equal(seen.length, KIDS, 'the reviewer got the whole list');
  assert.equal(db.step('G#1', 'review/children').output.length, KIDS, 'the saved list is whole again');
  assert.equal(res.outputs.apply.verdict, 'met');
});

test('a step that reads an earlier output as data says in plain words that the output is cut, and never fails on its shape', async () => {
  const db = open(':memory:');
  outcome(db, 3);
  const { code } = builtins({ tracker: { name: 'fake' } });
  const cut = cutRow(Array.from({ length: 5000 }, (_, i) => ({ id: idOf(i) })));
  // Each step that reads a list or an object from an earlier step, with the output it reads.
  const readers = { 'outcome.apply': 'review', 'proofs.any': 'due', 'proofs.count': 'read', 'proofs.red': 'count', 'proofs.explain': 'why', 'report.save': 'report', 'watch.fresh': 'look' };
  for (const [name, from] of Object.entries(readers)) {
    let fault = null;
    try { await code[name]({ db, run: 'G#1', key: 'G#1/job/reader', ticket: db.ticket('G'), outputs: { [from]: cut }, step: { id: 'reader' } }); }
    catch (e) { fault = e; }
    assert.ok(fault, `${name} read a cut output as whole`);
    assert.match(fault.message, new RegExp(`^step reader did not run: the saved output of the earlier step ${from} is cut \\(it was ${cut.bytes} bytes`), name);
    assert.doesNotMatch(fault.message, /is not a function|undefined|Cannot read/, name);
  }
  // A step that reads the same outputs whole runs as before.
  assert.equal(await code['proofs.any']({ outputs: { due: { proofs: [{ line: 1 }] } }, step: { id: 'any' } }), true);
});

test('the apply step of a review with a cut answer stops with the plain reason, and judges nothing', async () => {
  const db = open(':memory:');
  outcome(db, 3);
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  const agent = { run: async () => assert.fail('the review is not started again') };
  const adapters = { agent, tracker: { name: 'fake' } };
  const { code, waits } = builtins(adapters);
  db.setStep('G#1', 'review/children', 'done', await code['outcome.children']({ db, ticket: db.ticket('G') }));
  db.setStep('G#1', 'review/review', 'done', cutRow({ status: 'done', verdict: 'met', result: 'x'.repeat(70_000) }));
  const res = await runJob(db, { run: 'G#1', runbook: REVIEW, ticket: db.ticket('G'), code, waits, adapters });
  assert.notEqual(res.state, 'done');
  assert.match(String(res.error ?? db.step('G#1', 'review/apply').output?.failure?.error ?? db.step('G#1', 'review/apply').output?.error), /the saved output of the earlier step review is cut/);
  assert.notEqual(db.ticket('G').stage, 'done', 'the outcome stays open');
});
