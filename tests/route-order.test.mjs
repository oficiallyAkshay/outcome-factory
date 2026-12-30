// A new start and a go-on try Railway first, then the Production Mac, then this Mac (src/place.mjs seats). Each start leaves one
// record of the place it took and the places that had a free slot that could host it (src/route-order.mjs); the count of skips is what
// `slots check --route-order --hours <n>` prints. The slot view reads the same decision (src/slot-reasons.mjs whyView).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, placeDecision, goOn } from '../src/place.mjs';
import { remoteOf, DOWN, PLACE } from '../adapters/agent/remote.mjs';
import { failPlace, FAILED_AT } from '../adapters/agent/cells.mjs';
import { CELL } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';
import { recordRoute, noteFall, routeSkips, hereSkips, routeList, hereList, hereLine } from '../src/route-order.mjs';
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
// The table: each row sets the places, and says which place the ticket takes. A place that is full, down, held or closed is waited
// for, not skipped; a place that cannot host the step is one the run failed on (src/place.mjs: the rule leaves this Mac only once
// every other place failed or the settings hold none).
// Production Mac: free, full (its slots held), down, held (load), 0 slots, cannot host. Railway: free, full, closed, cannot host.
const cases = [
  ['Production Mac free, Railway free', {}, 'burst'],
  ['Production Mac full, Railway free', { full: true }, 'burst'],
  ['Production Mac down, Railway free', { down: true }, 'burst'],
  ['Production Mac held for load, Railway free', { held: 'load' }, 'burst'],
  ['Production Mac 0 slots, Railway free', { slots: 0 }, 'burst'],
  ['Production Mac cannot host the step, Railway free', { failed: ['other'] }, 'burst'],
  ['Railway has no cell up, Production Mac free', { closed: true }, 'remote'],
  ['Railway full, Production Mac free', { cellBusy: true }, 'remote'],
  ['Production Mac full, Railway full: the run waits', { full: true, cellBusy: true }, null],
  ['Production Mac full, Railway closed: the run waits', { full: true, closed: true }, null],
  ['Production Mac free, Railway cannot host the step', { failed: ['cells'] }, 'remote'],
  ['Production Mac full, Railway cannot host the step: the run waits', { full: true, failed: ['cells'] }, null],
  ['Production Mac and Railway both cannot host the step: this Mac', { failed: ['other', 'cells'] }, 'local'],
  ['Production Mac cannot host, Railway has no cell up yet: the run waits for one', { failed: ['other'], closed: true }, null],
];

for (const [name, c, want] of cases) {
  test(`place: ${name}`, () => {
    const { db } = world();
    const n = c.slots ?? 2, remote = remoteOf({ ...base, slots: n });
    if (!c.closed) up(db, 'svc-1');
    if (c.cellBusy) { hold(db, 'h0#1', 'remote'); db.kv(`${PLACE}h0#1`, 'burst:svc-1'); }
    if (c.full) for (let i = 0; i < n; i++) hold(db, `f${i}#1`, 'remote');
    if (c.down) db.kv(DOWN, db.now() + 3_600_000);
    db.upsertTicket(ticket);
    let run = null;
    if (c.failed) {
      run = 't1#1'; assert.ok(db.startRun({ id: run, ticket: 't1', job: 'build', lane: 'x', owner: 'me' }));
      for (const at of c.failed) failPlace(db, run, 'it cannot run there', remote, { at });
    }
    const got = placeDecision(db, db.ticket('t1'), { remote, total: n + 1 + (run ? 1 : 0), held: c.held ?? null, run });
    assert.equal(got.where, want);
    assert.equal(got.could[0] ?? null, want, 'the place taken is the first place that could host it');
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
  recordRoute(db, { run: 'r1', ticket: 't1', kind: 'start', took: 'burst', could: ['burst', 'remote', 'local'] });
  recordRoute(db, { run: 'r2', ticket: 't2', kind: 'start', took: 'remote', could: ['remote', 'local'] });
  recordRoute(db, { run: 'r3', ticket: 't3', kind: 'go-on', took: 'local', could: ['local'] });
  assert.equal(routeSkips(db, 24), 0);
  recordRoute(db, { run: 'r4', ticket: 't4', kind: 'start', took: 'local', could: ['remote', 'local'] });
  assert.equal(routeSkips(db, 24), 1, 'a start on this Mac while the Production Mac could host it');
  recordRoute(db, { run: 'r5', ticket: 't5', kind: 'go-on', took: 'remote', could: ['burst', 'remote'] });
  assert.equal(routeSkips(db, 24), 2, 'the Production Mac while Railway could host it');
  recordRoute(db, { run: 'r6', ticket: 't6', kind: 'start', took: 'remote', could: ['remote', 'burst'] });
  assert.equal(routeSkips(db, 24), 2, 'a record made while the Production Mac came first is no skip');
  assert.equal(db.routeRows(24).length, 6);
  assert.equal(recordRoute(db, { run: 'r5', ticket: 't5', kind: 'go-on', took: 'burst', could: [] }), false, 'one row for each run and kind');
});

test('the here-only check counts only starts on this Mac that an earlier place could have hosted', () => {
  const db = open(':memory:', { now: clock() });
  recordRoute(db, { run: 'h1', ticket: 't1', kind: 'start', took: 'local', could: ['local'] });
  recordRoute(db, { run: 'h2', ticket: 't2', kind: 'start', took: 'remote', could: ['burst', 'remote'] });
  assert.equal(hereSkips(db, 24), 0, 'a skip on the Production Mac is not a run that took this Mac');
  recordRoute(db, { run: 'h3', ticket: 't3', kind: 'start', took: 'local', could: ['burst', 'local'] });
  assert.equal(hereSkips(db, 24), 1);
  assert.equal(routeSkips(db, 24), 2);
});

test('a launch fault on the Production Mac and on Railway pins no run to this Mac; a pin from a real refusal still holds', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  up(db, 'svc-1'); db.upsertTicket(ticket);
  assert.ok(db.startRun({ id: 't1#1', ticket: 't1', job: 'build', lane: 'x', owner: 'me' }));
  failPlace(db, 't1#1', 'the other machine took no job, so it runs here: job service is restarting', remote, { at: 'other' });
  failPlace(db, 't1#1', '[cell] job service is unreachable (ECONNREFUSED)', remote, { at: 'cells' });
  const got = placeDecision(db, db.ticket('t1'), { remote, total: 4, run: 't1#1' });
  assert.equal(got.where, 'burst', 'the run is offered Railway again');
  assert.deepEqual(got.could, ['burst', 'remote']);
  failPlace(db, 't1#1', 'it cannot run there', remote, { at: 'cells' });
  assert.equal(placeDecision(db, db.ticket('t1'), { remote, total: 4, run: 't1#1' }).where, 'remote', 'a refusal still sends it on');
});

test('a go-on reads the places the run failed on, like the router: no skip is counted for a place that cannot host it', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  db.upsertTicket(ticket);
  assert.ok(db.startRun({ id: 't1#1', ticket: 't1', job: 'build', lane: 'x', owner: 'me' }));
  failPlace(db, 't1#1', 'it cannot run there', remote, { at: 'other' });
  failPlace(db, 't1#1', 'it cannot run there', remote, { at: 'cells' });
  const run = db.run('t1#1');
  assert.ok(goOn(db, run, { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null }, () => true));
  assert.deepEqual(JSON.parse(db.routeRows(24)[0].could), ['local']);
  assert.equal(routeSkips(db, 24), 0);
});

test('the route-order check lists each skipped run with its cause', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  recordRoute(db, { run: 'a#1', ticket: 'a', kind: 'start', took: 'local', could: ['remote', 'local'] });
  recordRoute(db, { run: 'b#1', ticket: 'b', kind: 'go-on', took: 'remote', could: ['burst', 'remote'] });
  db.upsertTicket({ ...ticket, id: 'b' });
  assert.ok(db.startRun({ id: 'b#1', ticket: 'b', job: 'build', lane: 'x', owner: 'me' }));
  failPlace(db, 'b#1', '[cell] took no job: job service is restarting', remote, { at: 'cells' });
  const list = routeList(db, 24);
  assert.deepEqual(list.map(x => [x.run, x.cause]), [['a#1', 'stale-free-slot'], ['b#1', 'launch-fault']]);
  db.kv(DOWN, db.now() + 60_000);
  assert.equal(routeList(db, 24)[0].cause, 'held-read-as-free');
});

test('a run that goes on in the place it already holds is recorded at that place, never as a start on this Mac', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  up(db, 'svc-1');
  hold(db, 't1#1', 'remote');
  const run = db.run('t1#1');
  assert.ok(goOn(db, run, { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null }, () => true));
  assert.equal(db.routeRows(24)[0].took, 'remote', 'it holds a Production Mac slot, so it took no slot here');
  assert.equal(hereSkips(db, 24), 0);
  hold(db, 't2#1', 'remote'); db.kv(`${PLACE}t2#1`, 'burst:svc-1');
  assert.ok(goOn(db, db.run('t2#1'), { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null }, () => true));
  assert.equal(db.routeRows(24).find(r => r.run === 't2#1').took, 'burst');
  hold(db, 't3#1', null);
  failPlace(db, 't3#1', 'it cannot run there', remote, { at: 'other' });
  failPlace(db, 't3#1', 'it cannot run there', remote, { at: 'cells' });
  assert.ok(goOn(db, db.run('t3#1'), { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null }, () => true, false));
  assert.equal(db.routeRows(24).find(r => r.run === 't3#1').took, 'local');
});

test('the here-only check lists each counted run with its ticket, step and reason, and skips a step only this Mac can host', () => {
  const { db } = world();
  hold(db, 'p1#1', null); hold(db, 'p2#1', null);
  db.setStep('p1#1', 'design/draw', 'running');
  recordRoute(db, { run: 'p1#1', ticket: 'p1', kind: 'start', took: 'local', could: ['burst', 'remote', 'local'] });
  recordRoute(db, { run: 'p2#1', ticket: 'p2', kind: 'start', took: 'local', could: ['local'] });
  const list = hereList(db, 24);
  assert.equal(list.length, 1, 'a step only this Mac can host is not counted');
  assert.equal(list[0].ticket, 'p1');
  assert.equal(list[0].step, 'design/draw');
  assert.deepEqual(list[0].could, ['burst', 'remote']);
  assert.match(hereLine(list[0]), /^p1 design\/draw start at .*burst or remote could host it \(stale-free-slot\)$/);
  assert.equal(hereSkips(db, 24), list.length);
});

test('a step Railway or the Production Mac can host never starts or goes on this Mac, free or full', () => {
  for (const full of [false, true]) {
    const { db } = world();
    const remote = remoteOf({ ...base, slots: 1 });
    if (full) { hold(db, 'f#1', 'remote'); }
    hold(db, 'q#1', null);
    const seat = seats(db, { remote, total: 3 });
    assert.notEqual(seat(db.ticket('q'), false, 0, 'q#1'), 'local', full ? 'the other machine is full: it waits' : 'it goes to a free place');
  }
});

test('a record made under the old order is never counted, and a run counts once', () => {
  const db = open(':memory:', { now: clock() });
  // Made while the Production Mac came before Railway: Railway was not yet first, so this is no skip.
  recordRoute(db, { run: 'o1', ticket: 't1', kind: 'start', took: 'local', could: ['remote', 'burst', 'local'] });
  assert.equal(routeSkips(db, 24), 0);
  recordRoute(db, { run: 'n1', ticket: 't2', kind: 'start', took: 'local', could: ['burst', 'remote', 'local'] });
  recordRoute(db, { run: 'n1', ticket: 't2', kind: 'go-on', took: 'local', could: ['burst', 'local'] });
  assert.equal(routeSkips(db, 24), 1, 'one run, one count');
  assert.equal(routeList(db, 24).length, 1);
});

test('a fresh start through goOn leaves its start record only, no second go-on record', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  db.upsertTicket(ticket);
  const run = { id: 't1#9', ticket: 't1', job: 'build', lane: 'x' };
  failPlace(db, 't1#9', 'it cannot run there', remote, { at: 'other' });
  failPlace(db, 't1#9', 'it cannot run there', remote, { at: 'cells' });
  assert.ok(goOn(db, run, { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null }, () => db.startRun({ ...run, owner: 'me' })));
  assert.equal(db.routeRows(24).length, 0);
});

test('a go-on that holds a place on the Production Mac is no skip while a Railway cell is free: only a run held here can move', () => {
  const { db } = world();
  const remote = remoteOf({ ...base, slots: 2 });
  up(db, 'svc-1');
  hold(db, 'g1#1', 'remote');
  const at = { remote, total: 4, localCap: Infinity, remoteCap: Infinity, held: null, L: null };
  assert.ok(goOn(db, db.run('g1#1'), at, () => true));
  const row = db.routeRows(24).find(r => r.run === 'g1#1');
  assert.equal(row.took, 'remote');
  assert.deepEqual(JSON.parse(row.could), ['remote'], 'the run holds the Production Mac, so that is the one place it can go on');
  assert.equal(routeSkips(db, 24), 0);
});

// A step that starts on this Mac after the Production Mac refused its run is a fall: it counts in the here-only check.
const fallRig = (otherHas = []) => {
  const db = open(':memory:', { now: clock() });
  const remote = remoteOf({ ...base, slots: 2 });
  remote.has = { here: [], other: otherHas, cells: [] };
  hold(db, 'n1#1', null);
  const refuse = (why, more = {}) => failPlace(db, 'n1#1', why, remote, { at: 'other', ...more });
  const fall = () => noteFall(db, { run: 'n1#1', ticket: 'n1', step: 'design/draw', remote });
  return { db, remote, refuse, fall };
};

test('a run the Production Mac refused that starts here counts once, and its line gives the reason', () => {
  const { db, refuse, fall } = fallRig();
  refuse('the job service refused the branch');
  fall(); fall();
  assert.equal(hereSkips(db, 24), 1);
  const [x] = hereList(db, 24);
  assert.equal(x.ticket, 'n1');
  assert.equal(x.step, 'design/draw');
  assert.match(hereLine(x), /^n1 design\/draw fall at .*remote could host it \(the job service refused the branch\)$/);
});

test('each reason leaves its own row, but the run counts once', () => {
  const { db, refuse, fall } = fallRig();
  refuse('first reason'); fall();
  refuse('second reason'); fall();
  assert.equal(db.fallRows(24).length, 2);
  assert.equal(hereSkips(db, 24), 1);
});

test('a refusal for a thing the Production Mac lacks is not counted; the same thing it holds is', () => {
  const lacking = fallRig();
  lacking.refuse('no browser there', { needs: ['signed-in-browser'] }); lacking.fall();
  assert.equal(hereSkips(lacking.db, 24), 0);
  const holding = fallRig(['signed-in-browser']);
  holding.refuse('no browser there', { needs: ['signed-in-browser'] }); holding.fall();
  assert.equal(hereSkips(holding.db, 24), 1);
});

test('a run already counted as a skip is not counted again as a fall', () => {
  const { db, refuse, fall } = fallRig();
  recordRoute(db, { run: 'n1#1', ticket: 'n1', kind: 'start', took: 'local', could: ['burst', 'local'] });
  refuse('the job service refused the branch'); fall();
  assert.equal(hereSkips(db, 24), 1);
  assert.deepEqual(hereList(db, 24).map(x => x.kind), ['start']);
});

test('a refusal by a cell alone is no fall', () => {
  const { db, remote, fall } = fallRig();
  failPlace(db, 'n1#1', 'it cannot run there', remote, { at: 'cells' });
  fall();
  assert.equal(hereSkips(db, 24), 0);
});

test('the count and the reason stay after the run drops its list of refusals', () => {
  const { db, refuse, fall } = fallRig();
  refuse('the job service refused the branch'); fall();
  db.kvDelete(`${FAILED_AT}n1#1`);
  assert.equal(hereSkips(db, 24), 1);
  assert.equal(hereList(db, 24)[0].cause, 'the job service refused the branch');
});
