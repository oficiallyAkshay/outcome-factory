// A ticket whose job is to take a pull request to merge is not done until that pull request is merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob, mergeTargets } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
const TICKET = { title: 'Take the leftovers pull request to merge-ready', body: 'The pull request: [o/app#72](https://tracker.example/review/x).' };

async function build(merged, ticket = TICKET) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', job: 'build', intent: 'open', ...ticket });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const heard = [], asked = [];
  const agent = { run: async ctx => { heard.push(ctx.instructions.join('\n')); return { status: 'done', result: 'checks green' }; } };
  const adapters = { agent, tracker: local({ db }), github: { merged: async pr => { asked.push(pr); return merged(heard.length); } } };
  const { code, waits } = builtins(adapters);
  const result = await runJob(db, { run: 'A#1', runbook: BUILD, ticket: db.ticket('A'), adapters, code, waits });
  return { result, heard, asked };
}

test('the pull requests a ticket must take to merge are read from its title and text', () => {
  assert.deepEqual(mergeTargets(TICKET), ['o/app#72']);
  assert.deepEqual(mergeTargets({ title: 'Take it to merge', body: 'https://github.com/o/r/pull/5 and o/r#5' }), ['o/r#5']);
  assert.deepEqual(mergeTargets({ title: 'Fix the parser', body: 'see o/r#5' }), [], 'a ticket whose title does not say to merge has none');
});

test('a ticket whose job is to take a pull request to merge goes back once while it is open, then fails', async () => {
  const { result, heard, asked } = await build(() => false);
  assert.equal(result.state, 'failed');
  assert.equal(heard.length, 2);
  assert.match(heard[1], /pull request o\/app#72 is not merged/);
  assert.deepEqual(asked, ['o/app#72', 'o/app#72']);
});

test('a ticket whose pull request merged, or whose state cannot be read, ends done', async () => {
  assert.equal((await build(() => true)).result.state, 'done');
  assert.equal((await build(() => null)).result.state, 'done');
  // Merged on the second look: the agent took it to merge after it was sent back.
  const later = await build(n => n > 1);
  assert.equal(later.result.state, 'done');
  assert.equal(later.heard.length, 2);
});
