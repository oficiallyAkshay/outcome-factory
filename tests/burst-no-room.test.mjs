// A refusal for no room in the Claude logins puts every Railway cell on hold, not one cell (adapters/agent/cells.mjs farLost,
// src/burst.mjs noRoomHold): no new cell starts, no job goes to Railway, waiting jobs take a free slot on a Mac, the hold ends at the
// reset time or after a recheck with one cell, and a refusal for another reason still affects only its own cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeRun, seats, cellView, takeCell, burstCells, farLost, freeCell } from '../src/place.mjs';
import { remoteOf, PLACE, DOWN } from '../adapters/agent/remote.mjs';
import { farWorked } from '../adapters/agent/cells.mjs';
import { CELL, WANT, noRoomHold } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';

const MIN = 60_000, remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 3;
const SAID = 'the job service has no lane with room (lane=none reason=pool: account 1 has no headroom (5-hour 0%, 7-day 98%); pool: no account has room)';
const up = (db, id) => db.kv(`${CELL}${id}`, JSON.stringify({ id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
const notTaken = reason => Object.assign(new Error(`the other machine took no job, so it runs here: ${reason}`), { remoteDown: true, reason, ...(/room/.test(reason) && { noRoom: true }) });
function onCell(db, id, ticket) {
  db.upsertTicket({ id: ticket, source: 'test', job: 'build', repo: 'priv' });
  assert.ok(db.startRun({ id, ticket, job: 'build', lane: 'x', owner: 'me' }));
  assert.ok(takeCell(db, id));
}
const fill = (db, id, ticket) => { db.upsertTicket({ id: ticket, source: 'test', job: 'build', repo: 'priv' }); assert.ok(db.startRun({ id, ticket, job: 'build', lane: 'x', owner: 'me' })); db.kv(`${PLACE}${id}`, 'remote'); };

test('a no-room refusal holds every cell: no new cell, no job to Railway, the waiting job starts on a Mac', () => {
  const { db } = world();
  up(db, 'svc-1'); up(db, 'svc-2');
  fill(db, 'R1#1', 'R1');
  onCell(db, 'T1#1', 'T1');
  assert.throws(() => { throw farLost(db, 'T1#1', notTaken(SAID), 300); }, /took no job/);
  assert.match(noRoomHold(db).why, /no headroom/);
  assert.equal(burstCells(db).find(c => c.id === 'svc-1').state, 'up', 'the cell is sound: it is not marked dead');
  assert.equal(freeCell(db), null, 'no job goes to a cell');
  db.upsertTicket({ id: 'T2', source: 'test', job: 'build', repo: 'here' });
  db.upsertTicket({ id: 'T3', source: 'test', job: 'build', repo: 'priv' });
  assert.equal(placeRun(db, db.ticket('T3'), { remote, total }), null, 'a job the Production Mac can host waits for it, full or not: this Mac does not take it');
  assert.equal(placeRun(db, db.ticket('T2'), { remote, total }), 'local', 'the waiting job that only this Mac can host takes a Mac slot');
  // With the Mac full, it waits and asks for no cell.
  fill(db, 'L1#1', 'L1'); db.kvDelete(`${PLACE}L1#1`); fill(db, 'L2#1', 'L2'); db.kvDelete(`${PLACE}L2#1`);
  assert.equal(placeRun(db, db.ticket('T2'), { remote, total }), null);
  const view = cellView(db, { remote, total, burst: { cells: 4, maxCells: 4 } });
  assert.equal(view.burstNoRoomUntil, noRoomHold(db).until);
  assert.match(view.burstNoRoomReason, /every Claude login of the Railway cells is near its limit.*no headroom/);
});

test('the hold ends at a reset time the refusal names', () => {
  const { db } = world();
  up(db, 'svc-1'); onCell(db, 'T1#1', 'T1');
  const reset = db.now() + 40 * MIN;
  farLost(db, 'T1#1', notTaken(`${SAID} resets at ${new Date(reset).toISOString()}`), 300);
  assert.equal(noRoomHold(db).until, reset);
  assert.match(cellView(db, { remote, total, burst: { cells: 4, maxCells: 4 } }).burstNoRoomReason, /a login limit resets/);
  db.now = () => reset + 1;
  assert.equal(noRoomHold(db), null, 'over at the reset time');
  assert.equal(freeCell(db)?.id, 'svc-1');
});

test('with no reset time the hold ends after 15 minutes, then one cell rechecks until a job there answers', () => {
  const { db } = world();
  up(db, 'svc-1'); up(db, 'svc-2'); onCell(db, 'T1#1', 'T1');
  const t0 = db.now();
  farLost(db, 'T1#1', notTaken(SAID), 300);
  assert.equal(noRoomHold(db).until, t0 + 15 * MIN);
  const clock = db.now; db.now = () => t0 + 15 * MIN;
  assert.equal(noRoomHold(db), null);
  db.upsertTicket({ id: 'T2', source: 'test', job: 'build', repo: 'priv' });
  db.upsertTicket({ id: 'T3', source: 'test', job: 'build', repo: 'priv' });
  const places = [];
  fill(db, 'R1#1', 'R1');
  const seat = seats(db, { remote, total: 2 });
  for (const t of ['T2', 'T3']) places.push(seat(db.ticket(t)));
  assert.equal(places.filter(p => p === 'burst').length, 1, 'the recheck sends one job, to one cell');
  onCell(db, 'T2#1', 'T2');
  farWorked(db, 'T2#1');
  assert.equal(db.kv('burst:noroom'), null, 'a job answered there: the recheck is over');
  db.now = clock;
});

test('a refusal for another reason still affects only its own cell', () => {
  const { db } = world();
  up(db, 'svc-1'); up(db, 'svc-2'); onCell(db, 'T1#1', 'T1');
  farLost(db, 'T1#1', notTaken('the job service is unreachable (ECONNREFUSED)'), 300);
  assert.equal(noRoomHold(db), null, 'no hold of every cell');
  assert.equal(burstCells(db).find(c => c.id === 'svc-1').state, 'dead');
  assert.equal(freeCell(db)?.id, 'svc-2', 'the other cell still takes a job');
});

test('the production host with no lane with room is full, not down: it holds runs for downSec and raises no engine:remote-down alarm', () => {
  const { db } = world();
  db.upsertTicket({ id: 'H1', source: 'test', job: 'build', repo: 'priv' });
  assert.ok(db.startRun({ id: 'H1#1', ticket: 'H1', job: 'build', lane: 'x', owner: 'me' }));
  const t0 = db.now();
  for (let i = 0; i < 4; i++) {
    db.kv(`${PLACE}H1#1`, 'remote');
    db.now = () => t0 + i * 400_000;
    assert.throws(() => { throw farLost(db, 'H1#1', notTaken(SAID), 300); }, /took no job/);
  }
  assert.equal(db.alarms().filter(a => a.key === 'engine:remote-down').length, 0, 'no alarm for a full host');
  assert.equal(db.kv('remote:out'), null, 'a full host starts no outage count');
  assert.ok(Number(db.kv(DOWN)) > 0, 'the host still takes no new run for a while');
});
