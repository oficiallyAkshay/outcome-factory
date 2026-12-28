// A ticket held because it waits for other tickets names them in the API view's `blockedBy`, beside `explain`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { explainer } from '../src/router.mjs';
import { recordStop } from '../src/restart-gate.mjs';

const L = { lanes: [{ id: 'main', catchAll: true, slots: 2 }], pools: [], slots: 2 };
const put = (db, id, o = {}) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], ...o });
// A run of the ticket that ended as a wait for `on`, with no blocker link left behind.
const waited = (db, id, on) => {
  db.startRun({ id: `r-${id}`, ticket: id, job: 'build' });
  recordStop(db, db.run(`r-${id}`), 'waits', on);
  db.moveRun(`r-${id}`, ['running'], 'cancelled', { reason: 'withdrawn', by: 'waits' });
};
const why = (db, id) => explainer(db, L).explain(db.ticket(id));

test('a start held for what the last run waited for names the tickets still open, and no done one', () => {
  let now = 1000;
  const db = open(':memory:', { now: () => now++ });
  put(db, 'T-1'); put(db, 'T-2'); put(db, 'T-3');
  waited(db, 'T-1', ['T-2', 'T-3', 'T-404']);
  assert.equal(why(db, 'T-1').code, 'unchanged');
  assert.deepEqual(why(db, 'T-1').on, ['T-2', 'T-3']);
  put(db, 'T-2', { intent: 'closed' }); // one of the two has ended: only the open one is named
  assert.deepEqual(why(db, 'T-1').on, ['T-3']);
  // A wait only for tickets that had ended before the run: the start is held still, and no blocker is named.
  put(db, 'T-4'); waited(db, 'T-4', ['T-2']);
  assert.equal(why(db, 'T-4').code, 'unchanged');
  assert.equal(why(db, 'T-4').on, undefined);
});

test('the list and the ticket read carry blockedBy only where the reason waits for a ticket', async t => {
  const db = open(':memory:');
  put(db, 'T-1'); put(db, 'T-2'); put(db, 'T-3', { blockers: ['T-2'] }); put(db, 'T-4');
  waited(db, 'T-1', ['T-2']);
  const srv = createApi(db, L).listen(0, '127.0.0.1');
  t.after(() => srv.close());
  await new Promise(r => srv.once('listening', r));
  const get = async p => (await fetch(`http://127.0.0.1:${srv.address().port}${p}`)).json();
  const list = new Map((await get('/api/tickets')).map(r => [r.id, r]));
  assert.deepEqual(list.get('T-1').blockedBy, ['T-2']);
  assert.deepEqual(list.get('T-1').blockers, [], 'no link is added');
  assert.deepEqual(list.get('T-3').blockedBy, ['T-2']);
  assert.ok(!('blockedBy' in list.get('T-4')));
  assert.deepEqual((await get('/api/tickets/T-1')).blockedBy, ['T-2']);
});
