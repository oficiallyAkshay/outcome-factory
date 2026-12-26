// The owner said no to a merge and wrote why: the run goes back to the agent with those words, and the new change is asked about.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { runJob } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { CONTRACT } from '../adapters/agent/result.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/b.md' }, { id: 'arm', kind: 'code', run: 'github.pr.arm' }] };

const world = () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T', source: 's', title: 'Change the page', job: 'build', intent: 'open', roles: ['owner-review'] });
  const told = [];
  const adapters = { tracker: local({ db }), github: { armMerge: async () => 'armed' },
    agent: { run: async ({ instructions }) => { told.push(JSON.stringify(instructions ?? [])); return { status: 'done', result: 'The page header shows a new colour.', attachments: ['look.png'] }; } } };
  const { code, waits } = builtins(adapters);
  db.startRun({ id: 'r', ticket: 'T', job: 'build' });
  db.setPr('r', 7);
  const go = () => runJob(db, { run: 'r', runbook: BUILD, ticket: db.ticket('T'), code, waits, adapters });
  return { db, go, told };
};

test('a no with a note goes back with the note, then asks about the new change', async () => {
  const { db, go, told } = world();
  await go();
  answer(db, 'T', { round: db.openQuestion('T').round, choice: 'Do not merge', text: 'The pictures are missing.' });
  const back = await go();
  assert.equal(back.redo, 'make');
  await go();
  assert.match(told.at(-1), /The pictures are missing/);
  assert.ok(db.openQuestion('T'), 'the owner is asked again');
});

test('a plain no still stops the run', async () => {
  const { db, go } = world();
  await go();
  answer(db, 'T', { round: db.openQuestion('T').round, choice: 'Do not merge', text: '' });
  const out = await go();
  assert.equal(out.state, 'failed');
});

// The owner ruled that agent runs may push (2026-12-09), so the run pushes what its ticket asks and never asks leave.
test('the agent is told to push by itself, never to ask, never the default branch, and to merge only when its prompt says to land', () => {
  assert.match(CONTRACT, /push this run's own branch or a review branch/);
  assert.match(CONTRACT, /never ask the owner to allow it or to do it/);
  assert.match(CONTRACT, /Never push the default branch\./);
  assert.match(CONTRACT, /merge the pull request of this run's branch only when your prompt says to land the work yourself; otherwise open none and merge none/);
});
