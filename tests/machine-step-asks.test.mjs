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
