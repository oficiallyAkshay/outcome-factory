// The agent that wrote the change also opens its pull request (src/landing.mjs). A release note the gate check refuses is a red
// check like any other: it goes back to the agent with its log, never to the owner as a question and never to an engine fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { mendNote } from '../scripts/plain-note.mjs';

const NOTE = 'Search the loads list by city name. The list shows each match at once.';
const SHIPPED = JSON.parse(readFileSync(new URL('../template/runbooks/build.json', import.meta.url), 'utf8'));
const LOG = 'Rule 1, one sentence: the note has 2 sentences.';

test('a note the gate refuses reaches the agent with the log, which changes its pull request and merges, with no fault and no question', async () => {
  let t = 1_800_000_000_000;
  const db = open(':memory:', { now: () => t }), calls = [];
  let pr = null;
  const hub = { slug: 'o/r', pr: async () => pr, findPr: async () => (pr?.state === 'open' ? { number: 7 } : null), changed: async () => pr?.state !== 'merged',
    branchFacts: async () => ({ tip: null, prs: pr ? [{ number: 7, state: pr.state.toUpperCase() }] : [] }), failedTests: async () => [], failedLog: async () => LOG };
  const agent = { run: async call => {
    calls.push(call);
    pr = { state: calls.length < 3 ? 'open' : 'merged', checks: { failing: calls.length < 3 ? ['gate'] : [], pending: [], cancelled: [] }, branch: branchFor('ABC-1') };
    return { status: 'done', result: 'Built.', prKind: 'feature', leftOut: [], proof: { sessionId: 's1' } };
  } };
  const adapters = { github: hub, agent };
  const { code, waits } = builtins(adapters);
  db.upsertTicket({ id: 'ABC-1', source: 'local', title: 'Search loads', body: 'Let a user search the loads list.', job: 'build', intent: 'open', repo: 'app' });
  db.startRun({ id: 'ABC-1#1', ticket: 'ABC-1', job: 'build', runbook: SHIPPED });
  let res;
  for (let i = 0; i < 12; i++) { t += 60_000; res = await runJob(db, { run: 'ABC-1#1', runbook: SHIPPED, ticket: db.ticket('ABC-1'), code, waits, adapters }); if (!res.redo) break; }
  assert.equal(res.state, 'done', JSON.stringify(res));
  assert.deepEqual(calls.map(c => c.step.id), ['make', 'land', 'land'], 'the check sends the unfinished work back');
  assert.ok(calls[2].instructions.join('\n').includes(LOG));
  assert.equal(db.openQuestion('ABC-1'), null, 'no question to the owner');
  assert.deepEqual(db.keyed('unknown:ABC-1#1:'), [], 'no break with no cause, so no engine fix');
});

test('a note is mended only to a sentence that passes every rule alone', () => {
  assert.equal(mendNote(NOTE, []), 'Search the loads list by city name.');
  assert.equal(mendNote('Improves things. Search the loads list by city name.', []), 'Search the loads list by city name.', 'a vague first sentence is skipped');
  assert.equal(mendNote('Search the loads list by city name.', []), null, 'one sentence needs no mend');
  assert.equal(mendNote('Things are made better. Improves things.', []), null, 'no sentence passes: no mend');
});
