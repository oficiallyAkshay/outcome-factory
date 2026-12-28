// A new start and a go-on try the Production Mac first, then Railway, then this Mac (src/place.mjs seats). Each start leaves one
// record of the place it took and the places that had a free slot that could host it (src/route-order.mjs); the count of skips is what
// `slots check --route-order --hours <n>` prints. The slot view reads the same decision (src/slot-reasons.mjs whyView).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, placeDecision } from '../src/place.mjs';
import { remoteOf, DOWN, PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';
import { recordRoute, routeSkips } from '../src/route-order.mjs';
import { whyView } from '../src/slot-reasons.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const base = { cmd: ['runner'], slots: 2, repos: ['far'], cellRepos: ['far'] };
const up = (db, id) => db.kv(`${CELL}${id}`, JSON.stringify({ id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
const ticket = { id: 't1', source: 'test', job: 'build', repo: 'far', outcome: 'o', labels: [] };
function hold(db, id, where) {
  db.upsertTicket({ id: id.split('#')[0], source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id, ticket: id.split('#')[0], job: 'build', lane: 'x', owner: 'me' }));
  if (where === 'remote') db.kv(`${PLACE}${id}`, 'remote');
}
// The table: each row sets the places, and says which place the ticket takes.
// Production Mac: free, full (its slots held), down, held (load), 0 slots, cannot host. Railway: free, full, closed, cannot host.
const cases = [
  ['Production Mac free, Railway free', {}, 'remote'],
  ['Production Mac full, Railway free', { full: true }, 'burst'],
  ['Production Mac down, Railway free', { down: true }, 'burst'],
  ['Production Mac held for load, Railway free', { held: 'load' }, 'burst'],
  ['Production Mac 0 slots, Railway free', { slots: 0 }, 'burst'],
  ['Production Mac cannot host the repository, Railway free', { repos: ['other'] }, 'burst'],
  ['Railway has no cell up, Production Mac free', { closed: true }, 'remote'],
  ['Railway full, Production Mac free', { cellBusy: true }, 'remote'],
  ['Production Mac full, Railway full, this Mac free', { full: true, cellBusy: true }, 'local'],
  ['Production Mac full, Railway has no cell up, this Mac free', { full: true, closed: true }, 'local'],
  ['Production Mac full, Railway cannot host, this Mac free', { full: true, cellRepos: ['other'] }, 'local'],
  ['Production Mac 0 slots, Railway has no cell up, this Mac free', { slots: 0, closed: true }, 'local'],
];

for (const [name, c, want] of cases) {
  test(`place: ${name}`, () => {
    const { db } = world();
    const n = c.slots ?? 2, remote = { ...remoteOf({ ...base, slots: n, repos: c.repos ?? base.repos }), cellRepos: c.cellRepos ?? base.cellRepos };
    if (!c.closed) up(db, 'svc-1');
    if (c.cellBusy) { hold(db, 'h0#1', 'remote'); db.kv(`${PLACE}h0#1`, 'burst:svc-1'); }
    if (c.full) for (let i = 0; i < n; i++) hold(db, `f${i}#1`, 'remote');
    if (c.down) db.kv(DOWN, db.now() + 3_600_000);
    db.upsertTicket(ticket);
    const got = placeDecision(db, db.ticket('t1'), { remote, total: n + 1, held: c.held ?? null });
    assert.equal(got.where, want);
    if (want) assert.equal(got.could[0], want, 'the place taken is the first place that could host it');
  });
}

test('the 2026-12-27 state: the Production Mac has free slots, so waiting tickets start there, never wait for a local cell', () => {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ ...base, slots: 4 });
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
  for (const id of ids) db.upsertTicket({ ...ticket, id });
  const seat = seats(db, { remote, total: 4 }); // 4 slots on the Production Mac, none here
  const took = ids.map(id => seat(db.ticket(id)));
  assert.deepEqual(took.slice(0, 4), ['remote', 'remote', 'remote', 'remote']);
});

test('the slot view and the placement read one decision', () => {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ ...base, slots: 1 });
  db.upsertTicket({ ...ticket, id: 'w1', });
  const view = { local: [null], remote: [null], burstCells: [] };
  const explain = t => ({ code: 'slots-full', text: `${t.id} waits` });
  const seat = seats(db, { remote, total: 2 });
  const out = whyView(db, { view, explain, remote, seat });
  const local = out.free.find(f => f.kind === 'local'), far = out.free.find(f => f.kind === 'remote');
  assert.equal(far.code, 'starts-next', 'the ticket starts on the Production Mac');
  assert.notEqual(local.ticket, 'w1', 'this Mac is not also promised the same ticket');
});

test('each start leaves one record; the check counts a planted skip and prints 0 for runs that followed the order', () => {
  const db = open(':memory:', { now: clock() });
  recordRoute(db, { run: 'r1', ticket: 't1', kind: 'start', took: 'remote', could: ['remote', 'burst', 'local'] });
  recordRoute(db, { run: 'r2', ticket: 't2', kind: 'start', took: 'burst', could: ['burst', 'local'] });
  recordRoute(db, { run: 'r3', ticket: 't3', kind: 'go-on', took: 'local', could: ['local'] });
  assert.equal(routeSkips(db, 24), 0);
  recordRoute(db, { run: 'r4', ticket: 't4', kind: 'start', took: 'local', could: ['remote', 'local'] });
  assert.equal(routeSkips(db, 24), 1, 'a start on this Mac while the Production Mac could host it');
  recordRoute(db, { run: 'r5', ticket: 't5', kind: 'go-on', took: 'burst', could: ['remote', 'burst'] });
  assert.equal(routeSkips(db, 24), 2, 'Railway while the Production Mac could host it');
  assert.equal(db.routeRows(24).length, 5);
  assert.equal(recordRoute(db, { run: 'r5', ticket: 't5', kind: 'go-on', took: 'burst', could: [] }), false, 'one row for each run and kind');
});
