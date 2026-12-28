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

test('totals count the board once until a ticket, line, entry or alarm is written, and read the run counts each time', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 't', job: 'build' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build', lane: 'm', ttl: 60_000, owner: 'me' });
  let reads = 0;
  const raw = db.raw.prepare.bind(db.raw);
  db.raw.prepare = sql => (/FROM tickets/.test(sql) && reads++, raw(sql));
  const first = totals(db, 0);
  assert.equal(reads, 1);
  db.noteAct('A#1', 'Running a tool');
  db.raw.prepare(`UPDATE runs SET state='done' WHERE id='A#1'`).run();
  const second = totals(db, 0);
  assert.equal(reads, 1, 'a write to runs alone counts no ticket again');
  assert.deepEqual([first.runs.done, second.runs.done], [0, 1], 'the run counts are read each time');
  db.upsertTicket({ id: 'B', source: 't' });
  assert.equal(totals(db, 0).tickets.filed, 2, 'a ticket write counts the board again');
  assert.equal(reads, 2);
  db.close();
});

test('totals count only outcomes, never a done ticket that has lines and is no outcome', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'HEAD-1', source: 't', title: 'a', body: '## Done when\n\n- one' });
  db.upsertTicket({ id: 'KID-1', source: 't', parent: 'HEAD-1', body: '## Done when\n\n- two' });
  db.upsertTicket({ id: 'LONE-1', source: 't', body: '## Done when\n\n- three' });
  for (const id of ['HEAD-1', 'KID-1', 'LONE-1']) db.raw.prepare(`UPDATE tickets SET stage='done' WHERE id=?`).run(id);
  assert.deepEqual(totals(db, 0).outcomes, { filed: 1, completed: 1 });
  db.close();
});
