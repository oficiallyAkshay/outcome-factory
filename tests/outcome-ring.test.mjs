// A link that would make two outcomes wait on each other is refused (owner, 2026-12-18): links are between tickets, and the wait
// holds whole outcomes. The shape: outcome O-1 is blocked by outcome O-2, and a ticket under O-2 is linked to wait on a ticket
// under O-1. No ticket link rings, yet nothing on either side can finish.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { fileChild } from '../src/child.mjs';
import { ringOf, ringText, firstRing } from '../src/ring.mjs';
import { local } from '../adapters/tracker/local.mjs';

// Two outcomes, each with two tickets; O-1 already waits on O-2.
function board(db = open(':memory:')) {
  db.upsertTicket({ id: 'O-1', source: 't', job: 'review', blockers: ['O-2'] });
  db.upsertTicket({ id: 'O-2', source: 't', job: 'review' });
  for (const [id, parent] of [['A-1', 'O-1'], ['A-2', 'O-1'], ['B-1', 'O-2'], ['B-2', 'O-2']]) db.upsertTicket({ id, source: 't', job: 'build', parent });
  return db;
}

test('ringOf finds the outcome ring a ticket link closes, and passes links that close none', () => {
  const db = board();
  const ring = ringOf(db.tickets(), 'B-1', 'A-1');
  assert.deepEqual(ring.outcomes, ['O-2', 'O-1']);
  assert.equal(ringText(ring), 'O-2 and O-1 would wait on each other');
  assert.equal(ringOf(db.tickets(), 'O-2', 'O-1')?.outcomes.length, 2, 'the outcome link itself rings too');
  assert.equal(ringOf(db.tickets(), 'A-2', 'A-1'), null, 'two tickets of one outcome');
  assert.equal(ringOf(db.tickets(), 'A-1', 'B-1'), null, 'the same way as the outcome link');
  assert.equal(ringOf(db.tickets(), 'B-1', 'O-1') !== null, true, 'a ticket under O-2 waiting on O-1 itself');
  assert.equal(ringOf(db.tickets(), 'B-1', 'O-2')?.outcomes.join(), 'O-2', 'a ticket waiting on its own outcome waits on itself');
  assert.equal(ringText({ outcomes: ['X', 'Y', 'Z'] }), 'X, Y and Z would wait on each other');
  db.upsertTicket({ id: 'O-2', source: 't', intent: 'closed' });
  assert.equal(ringOf(db.tickets(), 'B-1', 'A-1'), null, 'a finished outcome holds nothing');
});

test('the app refuses a link that makes two outcomes wait on each other, naming both, and writes nothing to the tracker', async t => {
  const db = board();
  const calls = [];
  const tracker = { block: async (a, b) => calls.push([a, b]), unblock: async () => {} };
  const srv = createApi(db, { tracker }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  t.after(() => srv.close());
  const put = (id, b) => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/blockers`, { method: 'PUT', body: JSON.stringify(b) });
  const r = await put('B-1', { add: ['A-1'] });
  assert.equal(r.status, 400);
  const e = await r.json();
  assert.equal(e.code, 'cycle');
  assert.match(e.error, /O-2 and O-1 would wait on each other/);
  assert.deepEqual(calls, []);
  assert.deepEqual(db.ticket('B-1').blockers, []);
  assert.equal((await put('A-2', { add: ['A-1'] })).status, 200, 'a link inside one outcome is taken');
  assert.equal((await put('B-2', { add: ['B-1', 'A-2'] })).status, 400, 'the second link of one request rings');
  assert.equal((await put('O-1', { remove: ['O-2'] })).status, 200);
  const crossing = await put('B-1', { add: ['A-1'] });
  assert.equal(crossing.status, 400, 'with the outcome link gone the same link still crosses two outcomes');
  assert.equal((await crossing.json()).code, 'crossing');
});

test('a ring link pulled from the tracker is reported, not applied; its other links are', async () => {
  const db = board();
  db.addEvent({ key: 'p1', source: 't', type: 'ticket.upsert', payload: { id: 'B-1', job: 'build', parent: 'O-2', blockers: ['A-1', 'B-2'] } });
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true });
  await c.tick(); await c.settle();
  assert.deepEqual(db.ticket('B-1').blockers, ['B-2']);
  const f = db.entries('B-1', 'finding').map(x => x.body.error);
  assert.equal(f.length, 1);
  assert.match(f[0], /B-1 waits on A-1 in the tracker.*O-2 and O-1 would wait on each other/);
});

test('the planner files a child without a link that would ring, and says so on the child', async () => {
  const db = board();
  const tracker = local({ db });
  const id = await fileChild(db, { tracker }, 'O-2', { key: 'k', title: 'More work', blockers: ['A-1', 'B-2'] });
  assert.deepEqual(db.ticket(id).blockers, ['B-2']);
  assert.match(db.entries(id, 'finding')[0].body.error, /not linked to wait on A-1.*O-2 and O-1 would wait on each other/);
});

test('at start a ring already on the board is one question that names the link to remove', async () => {
  const db = board();
  db.upsertTicket({ id: 'B-1', source: 't', blockers: ['A-1'] });
  const r = firstRing(db.tickets());
  assert.ok(['O-1>O-2', 'B-1>A-1'].includes(`${r.waiter}>${r.blocker}`), 'either link of the ring is the one to remove');
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1 });
  await c.tick(); await c.settle(); await c.tick(); await c.settle(); // the second start of the tick asks nothing again
  const asked = db.tickets().flatMap(t => db.entries(t.id, 'question').map(q => [t.id, q.body.text])).filter(([, x]) => x.startsWith('Remove the link'));
  assert.equal(asked.length, 1);
  assert.equal(asked[0][0], r.outcomes[0]);
  assert.equal(asked[0][1], `Remove the link: ${r.waiter} waits on ${r.blocker}?`);
  assert.equal(firstRing(board().tickets()), null, 'no ring, no question');
});

test('the search of a whole board leaves out only the link it asks about, and reads a large board once', () => {
  const t = (id, parent = null, blockers = [], stage = 'waiting') => ({ id, parent, blockers, stage });
  const two = [t('O-1'), t('O-2'), t('A-1', 'O-1', ['B-1']), t('B-1', 'O-2'), t('B-2', 'O-2', ['A-1'])];
  const r = firstRing(two);
  assert.deepEqual([r.waiter, r.blocker, r.outcomes], ['A-1', 'B-1', ['O-1', 'O-2']], 'a link of another ticket still counts');
  assert.equal(firstRing(two.map(x => (x.id === 'B-2' ? { ...x, stage: 'done' } : x))), null, 'a finished ticket holds nothing');
  assert.equal(firstRing([t('O-1'), t('O-2'), t('A-1', 'O-1', ['B-1']), t('B-1', 'O-2')]), null, 'the link itself is no way back');
  let reads = 0;
  const many = Array.from({ length: 300 }, (_, i) => new Proxy(t(`T-${i}`, null, i ? [`T-${i - 1}`] : []), { get: (o, k) => { if (k === 'id') reads++; return o[k]; } }));
  assert.equal(firstRing(many), null);
  assert.ok(reads < 300 * 60, `the board is read once, not once for each link: ${reads} reads`);
});
