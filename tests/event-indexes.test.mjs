// The list of events a proof waits for is read by its two indexes, and a run's runbook opens its stored file once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { open } from '../src/db.mjs';

const seen = fn => {
  const sql = [], all = StatementSync.prototype.all;
  StatementSync.prototype.all = function (...a) { sql.push(this.sourceSQL); return all.apply(this, a); };
  try { fn(); } finally { StatementSync.prototype.all = all; }
  return sql;
};

test('no walk of all events, and the same rows in the order they came', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'of-ev-')), 'w.db'), db = open(path, { now: () => 5 });
  const add = (key, type, payload = {}, source = 'github') => db.addEvent({ key, source, type, ticket: 'A', payload });
  add('1', 'note', { n: 1 }); add('2', 'ticket.upsert', { intent: 'ready', body: 'x' }); add('3', 'ticket.upsert', { intent: 'closed', body: 'x' });
  add('4', 'pr.merged', { number: 4 }); add('5', 'pr.merged', { number: 4 }, 'engine'); add('6', 'release.published', {});
  let got;
  const sql = seen(() => { got = db.eventsOf(null); }).find(q => /UNION ALL SELECT rowid/.test(q));
  assert.deepEqual(got.map(e => [e.type, e.payload]), [['note', { n: 1 }], ['ticket.upsert', { intent: 'closed' }], ['pr.merged', { number: 4 }], ['release.published', {}]]);
  assert.deepEqual(Object.keys(got[0]), ['type', 'ticket', 'at', 'payload']);
  const plan = new DatabaseSync(path).prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, 99).map(r => r.detail).join('\n');
  assert.match(plan, /USING INDEX events_proof/);
  assert.match(plan, /USING INDEX events_closed/);
});
