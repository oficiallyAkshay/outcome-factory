// A job's process asks for the events of its own ticket as its run ends, with the write lock held: it reads that ticket's events by
// the index and never the whole list, and it gets the same answer as the list gives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { open } from '../src/db.mjs';

test('the events of one ticket are read by the ticket, and match the whole list', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-end-')), 'w.db'), one = open(path);
  const add = (key, ticket, type, payload = {}, source = 'github') => one.addEvent({ key, source, type, ticket, payload });
  for (const t of ['A', 'B']) {
    add(`${t}1`, t, 'pr.merged', { number: 1 });
    add(`${t}2`, t, 'pr.merged', { number: 1 }, 'engine'); // the engine's own copy: left out
    add(`${t}3`, t, 'ticket.upsert', { intent: 'closed', title: 'x' });
    add(`${t}4`, t, 'ticket.upsert', { intent: 'ready' });
    add(`${t}5`, t, 'note', { text: 'n' });
  }
  const job = open(path), read = [], all = StatementSync.prototype.all;
  StatementSync.prototype.all = function (...a) { read.push(this.sourceSQL); return all.apply(this, a); };
  let near;
  try { near = job.eventsOf(['A']); } finally { StatementSync.prototype.all = all; }
  assert.deepEqual(near.map(e => e.type), ['pr.merged', 'ticket.upsert', 'note']);
  assert.ok(!read.some(q => /FROM events\s+WHERE rowid > \?/.test(q)), 'the whole list is not read');
  assert.equal(job.eventsOf(null).length, 6); // the list is read now, and answers from here on
  assert.deepEqual(job.eventsOf(['A']), near);
  assert.deepEqual(job.eventsOf(['A', 'B'], near.at(-1).at + 1e6), []);
});
