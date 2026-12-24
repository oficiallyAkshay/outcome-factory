// A review's pick is asked once: a later ticket of the same review never asks it again (owner, 2026-12-10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, ask, settleRepicks } from '../src/questions.mjs';
import { pickQuestion } from '../src/picks.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }] };
const WHICH = { need: { kind: 'ticket' }, text: 'Which of the 3 site fixes do you want merged?', multi: true, class: 'brand', suggestion: 'One', evidence: ['e'],
  choices: ['One', 'Two', 'Three'].map(label => ({ label, description: `${label} is better.` })) };
const FOUND = [{ key: 'one', title: 'One', problem: 'It wraps.', visible: false }, { key: 'two', title: 'Two', problem: 'It hides.', visible: false }];

// REVIEW holds FIRST, whose pick he answered with `said`, and LATER, a ticket filed after it.
const world = (said = 'One, Two') => {
  const db = open(':memory:');
  const add = (id, parent) => db.upsertTicket({ id, source: 's', title: id, job: 'build', intent: 'open', parent, roles: ['owner-review'] });
  add('REVIEW', null); add('FIRST', 'REVIEW'); add('LATER', 'REVIEW');
  ask(db, 'FIRST', WHICH);
  answer(db, 'FIRST', { round: 1, text: said });
  const run = reply => {
    let asked = false;
    const adapters = { tracker: { ...local({ db }), roles: async id => db.ticket(id).roles }, agent: { run: async () => {
      if (reply.question && !asked) { asked = true; throw Object.assign(new Error('blocked'), { blocked: true, question: structuredClone(reply.question) }); }
      return { status: 'done', result: 'x', ...reply.out };
    } } };
    const { code, waits } = builtins(adapters);
    db.startRun({ id: 'r', ticket: 'LATER', job: 'build' });
    return () => runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('LATER'), code, waits, adapters });
  };
  const notes = () => db.entries('LATER', 'note').map(e => e.body.text ?? '').join('\n');
  return { db, run, notes };
};

test('a later ticket of the review that lists the findings again asks no new pick', async () => {
  const w = world();
  const out = await w.run({ out: { findings: FOUND } })();
  assert.equal(out.state, 'done');
  assert.equal(w.db.openQuestion('LATER'), null);
  assert.match(w.notes(), /you already picked on FIRST \(.*One.*\)/);
});

test('a later ticket of the review cannot ask which fixes again in its own words', async () => {
  const w = world();
  const out = await w.run({ question: { ...WHICH, text: 'Which of these 3 changes should ship?', choices: ['A', 'B', 'C'].map(label => ({ label, description: 'Better.' })), suggestion: 'A' } })();
  assert.equal(out.state, 'done');
  assert.equal(w.db.openQuestion('LATER'), null);
});

test('after words of his that ask for a change, a new pick is asked', async () => {
  const w = world('All the phone pictures are broken. Fix them.');
  await w.run({ out: { findings: FOUND } })();
  assert.ok(w.db.openQuestion('LATER'));
});

test('a repeat pick that is already open closes at start, with no answer in his name, and its run goes on', async () => {
  const w = world();
  const go = w.run({});
  ask(w.db, 'LATER', pickQuestion([{ key: 'one', title: 'One', text: 'It wraps.' }]));
  w.db.setStep('r', 'build/make', 'waiting', { picks: { round: 1, out: { status: 'done', result: 'x' } }, until: { kind: 'question', ticket: 'LATER', round: 1 } });
  w.db.moveRun('r', ['running'], 'waiting', { keepStage: true });
  assert.equal(settleRepicks(w.db), 1);
  assert.equal(w.db.openQuestion('LATER'), null);
  assert.equal(w.db.entries('LATER', 'answer').length, 0);
  w.db.moveRun('r', ['waiting'], 'running');
  assert.equal((await go()).state, 'done');
});
