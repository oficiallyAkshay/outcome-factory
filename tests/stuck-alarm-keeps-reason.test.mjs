// The alarm of a held step names the agent's whole reason, not the first 190 characters after a long lead-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { holdFailure } from '../src/failure.mjs';
import { bundleOf } from '../src/runner.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'build.md' }] };

test('a long cause reaches the stuck alarm up to its closing words', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'S-1', source: 'local', title: 'S-1', job: 'build' });
  assert.ok(db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build', runbook: bundleOf({ build }, 'build') }));
  const cause = `The agent ended the step as failed 4 times. It ran again 3 times with what it tried, and could not finish. Reason: ${'the base work is not merged yet, '.repeat(7)}END-OF-REASON`;
  assert.ok(cause.length > 300 && cause.length < 600);
  holdFailure(db, { ticket: 'S-1', run: 'S-1#1', sid: 'build/make', error: 'x', kind: 'fatal', cause }, cause);
  const a = db.alarms().find(x => x.key === 'engine:stuck:S-1:build/make');
  assert.match(a.text, /END-OF-REASON/);
});
