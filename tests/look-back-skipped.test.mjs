// The send-back for an open part that says the same as the ticket's own Done when names the skipped mark when the ticket has an earlier
// answer of the owner (src/look-again.mjs LOOK_BACK), so a part he dropped is marked and not asked again.
// Replay of a live case: round 1 was answered "Drop this part", the run listed the part as left out, got the text, and asked again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { LOOK_BACK } from '../src/look-again.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'report', kind: 'code', run: 'report' }] };
const PART = 'The root run is asked for again';

function setup(results, { answered }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'The janitor runs', body: 'Goal\n\n## Done when\n- The root run is asked for again\n- The janitor reports', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Run the janitor', parent: 'O-1', job: 'build', intent: 'open', repo: 'jan', line: 1 });
  if (answered) {
    db.addEntry({ ticket: 'B-1', kind: 'question', round: 1, key: 'q:B-1:1', body: { text: 'Ask for the root run?' } });
    db.addEntry({ ticket: 'B-1', kind: 'answer', round: 1, key: 'a:B-1:1', body: { choice: 'Drop this part', text: 'Drop this part' } });
  }
  let n = 0;
  const adapters = { agent: { run: async () => ({ status: 'done', ...results[Math.min(n++, results.length - 1)] }) }, tracker: local({ db }) };
  db.startRun({ id: 'B-1#1', ticket: 'B-1', job: 'build' });
  const go = () => runJob(db, { run: 'B-1#1', runbook: BUILD, ticket: db.ticket('B-1'), adapters, code: { report: () => 'r' } });
  return { db, go, calls: () => n, said: () => db.entries('B-1', 'instruction').map(e => e.body.text).join('\n') };
}
const OPEN = { result: 'Done the rest.', leftOut: [{ part: PART, state: 'own' }] };
const MARKED = { result: 'Done the rest.', leftOut: [{ part: PART, state: 'own', skipped: { ticket: 'B-1', round: 1 } }] };

test('with a round 1 answer the send-back names round 1 and the skipped mark, and a result that sets the mark ends done with no question', async () => {
  const { db, go, calls, said } = setup([OPEN, MARKED], { answered: true });
  const res = await go();
  assert.equal(res.state, 'done', res.error);
  assert.equal(calls(), 2);
  assert.match(said(), /B-1 round 1/);
  assert.match(said(), /"skipped":\{"ticket":"\.\.","round":\.\.\}/);
  assert.match(said(), /never asked again/);
  assert.equal(db.entries('B-1', 'question').length, 1, 'no second question');
});

test('a ticket with no earlier answer gets the text as it is', async () => {
  const { go, said } = setup([OPEN, OPEN], { answered: false });
  await go();
  assert.doesNotMatch(said(), /skipped|answered earlier/);
  assert.equal(LOOK_BACK([], ['x']), LOOK_BACK([], ['x'], []));
  assert.match(LOOK_BACK([], ['x']), /^These open parts say the same/);
});
