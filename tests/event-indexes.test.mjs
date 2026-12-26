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

test('the events are grouped by ticket once: asking for each ticket never goes through the whole list again', () => {
  let at = 0;
  const db = open(':memory:', { now: () => ++at }), ids = Array.from({ length: 50 }, (_, i) => `T-${i}`);
  for (const n of [1, 2]) for (const id of ids) db.addEvent({ key: `${id}:${n}`, source: 'github', type: 'pr.merged', ticket: id, payload: { number: n } });
  let reads = 0;
  const all = db.eventsOf(null), mid = all[60].at;
  for (const e of all) { const t = e.ticket; Object.defineProperty(e, 'ticket', { enumerable: true, get: () => { reads++; return t; } }); }
  const got = ids.map(id => db.eventsOf([id]));
  assert.ok(reads <= all.length * 2, `${reads} reads of ${all.length} events for ${ids.length} tickets`);
  assert.deepEqual(got.map(es => es.map(e => e.payload.number)), ids.map(() => [1, 2]));
  // Several tickets, a time and a repeated id: the rows in the order they came, each once.
  assert.deepEqual(db.eventsOf(['T-20', 'T-3', 'T-20']).map(e => e.at), all.filter(e => ['T-3', 'T-20'].includes(e.ticket)).map(e => e.at));
  assert.deepEqual(db.eventsOf(ids, mid), all.filter(e => e.at > mid));
  // A new event is seen at the next ask.
  db.addEvent({ key: 'new', source: 'github', type: 'pr.merged', ticket: 'T-3', payload: { number: 3 } });
  assert.deepEqual(db.eventsOf(['T-3']).map(e => e.payload.number), [1, 2, 3]);
});
