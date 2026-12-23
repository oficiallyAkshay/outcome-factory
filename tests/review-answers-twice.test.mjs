// A review that answers twice keeps the tickets of its full answer, and one that says more with no ticket is asked once for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { parseResult } from '../adapters/agent/result.mjs';

const FULL = 'RESULT: {"status":"done","result":"Four fixes are left","verdict":"more","tickets":[{"title":"Fix A"},{"title":"Fix B"}]}';
const SHORT = 'RESULT: {"status":"done","result":"Review already given: verdict more, with two tickets","verdict":"more"}';

test('a later RESULT that names no lines and no tickets does not replace an earlier full one', () => {
  const r = parseResult(`The report came in.\n${FULL}\nAnd then.\n${SHORT}\n`);
  assert.equal(r.tickets.length, 2);
  assert.equal(r.result, 'Four fixes are left');
  assert.equal(parseResult(`${SHORT}\n${FULL}`).tickets.length, 2, 'a later full one still wins');
  assert.match(parseResult(`${SHORT}\n${SHORT}`).result, /already given/, 'two short ones: the last');
});

function world() {
  const db = open(':memory:');
  const made = [];
  const tracker = { name: 'fake', create: async ({ key, ...t }) => { const x = { id: `N-${made.length + 1}`, ...t, job: 'build', outcome: t.parent }; made.push(x); return x; } };
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'K', source: 's', parent: 'G', job: 'build', intent: 'closed', line: 1, title: 'Fix the report' });
  db.raw.prepare(`INSERT INTO lines (outcome, line, text, state, run) VALUES ('G', 1, 'Findings fixed', 'open', 'G#1')`).run();
  return { db, made, code: builtins({ tracker }).code };
}
const ctx = (db, run) => ({ db, run, ticket: db.ticket('G'), step: { onFail: 'review' },
  outputs: { review: { verdict: 'more', result: 'Four findings stand: A, B, C, D', lines: [{ line: 1, result: 'not met', value: 'four open', evidence: 'the report' }] } } });

test('a review with verdict more and no tickets is asked once for them, then the ticket carries the review words', async () => {
  const { db, made, code } = world();
  await assert.rejects(code['outcome.apply'](ctx(db, 'G#1')), e => /no ticket/.test(e.message) && /named no ticket/.test(e.reask));
  assert.equal(made.length, 0, 'no empty ticket is filed on the first answer');
  db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:G#1:review:1', body: { text: 'again' } });
  await code['outcome.apply'](ctx(db, 'G#1'));
  assert.equal(made.length, 1);
  assert.match(made[0].body, /The review said: Four findings stand/);
  assert.match(made[0].body, /Done tickets under this line: K/);
});
