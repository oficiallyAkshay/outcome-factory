import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { totals } from '../src/totals.mjs';

test('totals count the work, its depth, its questions and its errors, and hold no text', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'SECRET-1', source: 't', title: 'private title', body: '## Done when\n\n- first private line\n- second private line' });
  db.upsertTicket({ id: 'SECRET-2', source: 't', parent: 'SECRET-1' });
  db.upsertTicket({ id: 'SECRET-3', source: 't', parent: 'SECRET-2', blockers: ['SECRET-4'] });
  db.upsertTicket({ id: 'SECRET-4', source: 't', intent: 'closed', blockers: ['SECRET-3'] }); // a loop must end
  db.addEntry({ ticket: 'SECRET-2', kind: 'question', round: 1, body: { text: 'private ask' } });
  db.addEntry({ ticket: 'SECRET-2', kind: 'answer', round: 1, body: { text: 'private answer' } });
  db.addEntry({ ticket: 'SECRET-3', kind: 'question', round: 1, body: { text: 'private ask' } });
  db.addEntry({ ticket: 'SECRET-3', kind: 'finding', body: { kind: 'checks-failed', error: 'private error' } });
  db.addEntry({ ticket: 'SECRET-3', kind: 'finding', body: { error: 'no kind' } });
  const t = totals(db, 2);
  assert.equal(t.tickets.filed, 4);
  assert.equal(t.tickets.done, 1);
  assert.deepEqual(t.outcomes, { filed: 2, completed: 0 });
  assert.deepEqual(t.done_when_lines, { total: 2, met: 0, not_met: 0, open: 2 });
  assert.equal(t.graph.depth, 3);
  assert.equal(t.graph.blocker_chain, 2);
  assert.equal(t.workstreams, 2);
  assert.deepEqual(t.questions, { asked: 2, answered: 1 });
  assert.deepEqual(t.errors, { checks_failed: 1 });
  assert.doesNotMatch(JSON.stringify(t), /private|SECRET/);
  db.close();
});
