// A question of class other whose only call is a run again or a step on the engine machine is never posted: the step fails under the
// retry rule and a stepfail entry records it (src/choice-rules.mjs machineStepAsk, src/runner.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, bundleOf } from '../src/runner.mjs';
import { machineStepAsk } from '../src/choice-rules.mjs';
import { local } from '../adapters/tracker/local.mjs';

test('a suggestion or a set of choices that is a run again or an engine-machine step is read as a machine step', () => {
  for (const suggestion of ['Run `outcome-factory faults --reports` on the engine machine and read the count.', 'Retry the merge later', 'Rerun the Mac check later', 'Let the engine run this ticket again'])
    assert.equal(machineStepAsk({ suggestion }), true, suggestion);
  assert.equal(machineStepAsk({ choices: [{ label: 'Run it again', description: 'x' }, { label: 'Try again on the engine machine', description: 'y' }] }), true);
  for (const suggestion of ['Use the blue logo', 'Keep the report and build nothing'])
    assert.equal(machineStepAsk({ suggestion }), false, suggestion);
  assert.equal(machineStepAsk({ choices: [{ label: 'Run it again', description: 'x' }, { label: 'Use the blue logo', description: 'y' }] }), false);
  assert.equal(machineStepAsk({}), false);
});

test('a blocked agent whose question is a run again is not posted: the step fails and a stepfail entry is stored', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Write the guide', job: 'build', intent: 'open', repo: 'x' });
  const run = 'W-1#1', only = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const question = { need: { kind: 'ticket' }, text: 'Can the engine run this ticket again?', class: 'other', body: 'The step needs the engine machine.', suggestion: 'Run it again on the engine machine', evidence: ['it needs the live engine'] };
  const agent = { run: async () => { throw Object.assign(new Error('blocked'), { blocked: true, question }); } };
  assert.ok(db.startRun({ id: run, ticket: 'W-1', job: 'build', runbook: bundleOf({ build: only }, 'build') }));
  await executeRun(db, run, { runbooks: { build: only }, rules: {}, adapters: { agent, tracker: local({ db }) }, code: {}, waits: {} });
  assert.equal(db.entries('W-1', 'question').length, 0, 'nothing is posted to the owner');
  assert.ok(db.entries('W-1', 'stepfail').length >= 1, 'the failed step is counted');
});

test('at start, an open class-other question that asks only for a run again closes and its step runs again as a counted try', async () => {
  const { ask } = await import('../src/questions.mjs');
  const { until } = await import('../src/until.mjs').then(m => ({ until: m.question }));
  const { closeMachineAsks } = await import('../src/retry-close.mjs');
  const db = open(':memory:');
  for (const id of ['W-2', 'W-3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', repo: 'x' });
  const only = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };
  const wait = (ticket, suggestion, cls) => {
    const run = `${ticket}#1`;
    assert.ok(db.startRun({ id: run, ticket, job: 'build', runbook: bundleOf({ build: only }, 'build') }));
    const round = ask(db, ticket, { text: 'Can the engine run this again?', choices: [{ label: 'Yes', description: 'a' }, { label: 'No', description: 'b' }], class: cls, need: { kind: 'step', step: 'build/make' }, suggestion, evidence: ['e'] });
    db.setStep(run, 'build/make', 'waiting', { asked: round, until: until(ticket, round, { answer: true }) });
    db.moveRun(run, [db.runsOf(ticket).find(r => r.id === run).state], 'waiting', {});
    return { run, round };
  };
  const a = wait('W-2', 'Retry the merge later', 'other'), b = wait('W-3', 'Retry the merge later', 'money');
  assert.equal(closeMachineAsks(db), 1);
  assert.equal(db.openQuestion('W-2'), null, 'the run-again question is closed');
  assert.ok(db.openQuestion('W-3'), 'a question of an owner class stays');
  assert.equal(db.entries('W-2', 'stepfail').length, 1, 'the existing count sees it');
  assert.equal(db.waitingStep(a.run).output.kind, 'retry');
  assert.equal(closeMachineAsks(db), 0, 'a second start changes nothing');
  assert.ok(b.run);
});

test('the first run-again question of a design draw goes back once with the live-check way; the run then ends done with no question', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'W-4', source: 'local', title: 'Draw the window', job: 'build', intent: 'open', repo: 'x' });
  const run = 'W-4#1', only = { id: 'build', steps: [{ id: 'draw', kind: 'agent', index: 'build.md' }] };
  const question = { need: { kind: 'ticket' }, text: "Draw the window on the live engine's answers and post its measured height here?", class: 'other', body: 'It needs the live engine.', suggestion: 'Run it again on the engine machine', evidence: ['live engine'] };
  let calls = 0;
  const agent = { run: async () => { calls++; if (calls === 1) throw Object.assign(new Error('blocked'), { blocked: true, question }); return { status: 'done', result: 'drawn', leftOut: [{ part: 'Is the window height measured on the live engine?', state: 'live' }] }; } };
  assert.ok(db.startRun({ id: run, ticket: 'W-4', job: 'build', runbook: bundleOf({ build: only }, 'build') }));
  await executeRun(db, run, { runbooks: { build: only }, rules: {}, adapters: { agent, tracker: local({ db }) }, code: {}, waits: {} });
  assert.equal(calls, 2, 'the agent was sent back once');
  assert.equal(db.entries('W-4', 'question').length, 0, 'nothing is posted to the owner');
  assert.equal(db.entries('W-4', 'stepfail').length, 0, 'the step did not fail');
});
