// A link between tickets of two outcomes, such as one added by hand in the tracker, is read as a link between the two outcomes:
// the engine cannot stop such a link, so it starts no work early on one. Everything under the waiting outcome holds, its card
// names both tickets, and a link that would make the outcomes wait on each other this way is one finding and holds nothing new.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { plan } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explain } from './fixtures/router-view.mjs';
import { ringOf } from '../src/ring.mjs';
import { createController } from '../src/controller.mjs';

const clock = (start = 1000) => { let t = start; return () => ++t; };
const ALL = layoutOf([{ id: 'all', catchAll: true, slots: 5 }], 5, []);
const ids = picks => picks.map(p => p.ticket.id).sort();

// Outcome O-1 with A-1, A-2, A-3; outcome O-2 with B-1, B-2. A-1 is linked in the tracker to wait on B-1.
function board() {
  const db = open(':memory:', { now: clock() });
  for (const id of ['O-1', 'O-2']) db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open' });
  for (const [id, parent] of [['A-1', 'O-1'], ['A-2', 'O-1'], ['A-3', 'O-1'], ['B-1', 'O-2'], ['B-2', 'O-2']]) db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent });
  db.upsertTicket({ id: 'A-1', source: 'test', blockers: ['B-1'] });
  return db;
}

test('a link from a ticket of one outcome to a ticket of another holds every ticket of the waiting outcome', () => {
  const db = board();
  assert.deepEqual(ids(plan(db, ALL)), ['B-1', 'B-2'], 'nothing of O-1 starts');
  assert.equal(explain(db, 'A-1', ALL), 'Blocked by B-1');
  for (const id of ['A-2', 'A-3']) assert.equal(explain(db, id, ALL), 'A-1 is blocked by B-1, a ticket of another outcome: the link is read as an outcome link, so O-1 waits on B-1');
  db.setIntent('B-1', 'closed');
  assert.deepEqual(ids(plan(db, ALL)), ['A-1', 'A-2', 'A-3', 'B-2'], 'with the blocker done the waiting outcome starts');
});

test('a crossing link to a finished ticket still holds the open work behind that ticket', () => {
  const db = board();
  db.upsertTicket({ id: 'B-1', source: 'test', blockers: ['B-2'] });
  db.setIntent('B-1', 'closed');
  assert.deepEqual(ids(plan(db, ALL)), ['B-2']);
  assert.equal(explain(db, 'A-3', ALL), 'A-1 is blocked by B-1, a ticket of another outcome: the link is read as an outcome link, so O-1 waits on B-2');
});

test('a crossing link holds nothing when its ticket is finished or its blocker is cancelled', () => {
  const db = board();
  db.setIntent('A-1', 'closed');
  assert.deepEqual(ids(plan(db, ALL)), ['A-2', 'A-3', 'B-1', 'B-2'], 'a finished ticket\'s link holds nothing new');
  const db2 = board();
  db2.setIntent('B-1', 'cancelled');
  assert.deepEqual(ids(plan(db2, ALL)), ['A-1', 'A-2', 'A-3', 'B-2']);
});

test('ringOf reads a crossing link as an outcome link: a second crossing link back rings', () => {
  const db = board();
  const ring = ringOf(db.tickets(), 'B-2', 'A-3');
  assert.deepEqual(ring?.outcomes, ['O-2', 'O-1'], 'B-2 waiting on A-3 would make O-2 and O-1 wait on each other');
  assert.equal(ringOf(db.tickets(), 'A-2', 'B-2'), null, 'the same way as the first link');
  assert.equal(ringOf(db.tickets(), 'A-2', 'A-3'), null, 'inside one outcome');
});

test('a crossing link from the tracker that would loop is one finding and holds nothing new', async () => {
  const db = board();
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true });
  for (const key of ['p1', 'p2']) {
    db.addEvent({ key, source: 't', type: 'ticket.upsert', payload: { id: 'B-2', job: 'build', parent: 'O-2', blockers: ['A-3'] } });
    await c.tick(); await c.settle();
  }
  assert.deepEqual(db.ticket('B-2').blockers, [], 'the loop link is not applied');
  const f = db.entries('B-2', 'finding').map(x => x.body.error);
  assert.equal(f.length, 1);
  assert.match(f[0], /B-2 waits on A-3 in the tracker.*O-2 and O-1 would wait on each other/);
  assert.deepEqual(ids(plan(db, ALL)), ['B-1', 'B-2'], 'O-2 holds nothing new; O-1 still waits on O-2');
});

test('a link to a lone ticket or to one the board never read holds only the ticket linked to it', () => {
  const db = board();
  db.upsertTicket({ id: 'A-1', source: 'test', blockers: ['L-1', 'ext-1'] });
  db.upsertTicket({ id: 'L-1', source: 'test', job: 'build' });
  assert.deepEqual(ids(plan(db, ALL)), ['A-2', 'A-3', 'B-1', 'B-2', 'L-1']);
  assert.equal(explain(db, 'A-1', ALL), 'Blocked by L-1, ext-1');
});
