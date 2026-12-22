// The burst settings (adapters.agent.burst, src/burst.mjs): checked at start, a fault names its field; no block, no change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { burstOf, burstTick } from '../src/burst.mjs';
import { placeRun, cellView } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const now = Date.parse('2026-12-22T12:00:00Z');

test('a bad `after`, `cells` over `maxCells`, or a past `endsAt` is refused with its field name', () => {
  assert.deepEqual(burstOf({}, now), { after: 5, cells: 4, maxCells: 4, idleMinutes: 20, maxDollarsPerHour: 5, dollarsPerCellHour: 0.11, endsAt: Date.parse('2027-01-03T19:00:00-05:00') });
  for (const after of [0, 2.5, '5', -1]) assert.throws(() => burstOf({ after }, now), /adapters\.agent\.burst\.after must be a whole number/);
  assert.throws(() => burstOf({ cells: 5 }, now), /adapters\.agent\.burst\.cells \(5\) is over adapters\.agent\.burst\.maxCells \(4\)/);
  assert.throws(() => burstOf({ cells: 4, maxCells: 3 }, now), /burst\.cells/);
  assert.throws(() => burstOf({ endsAt: '2026-12-01T00:00:00Z' }, now), /adapters\.agent\.burst\.endsAt .* is in the past/);
  assert.throws(() => burstOf({ endsAt: 'soon' }, now), /adapters\.agent\.burst\.endsAt must be an ISO time/);
  assert.throws(() => burstOf({ idleMinutes: 0 }, now), /burst\.idleMinutes/);
  assert.throws(() => burstOf({ maxDollarsPerHour: -1 }, now), /burst\.maxDollarsPerHour/);
});

test('no `burst` block leaves placeRun and cellView unchanged', () => {
  assert.equal(burstOf(undefined), null);
  const db = open(':memory:', { now: () => now });
  const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['priv'] }), total = 2;
  db.upsertTicket({ id: 'P1', source: 'test', job: 'build', repo: 'priv' });
  const before = cellView(db, { remote, total });
  assert.equal(placeRun(db, db.ticket('P1'), { remote, total }), 'remote');
  assert.ok(db.startRun({ id: 'P1#1', ticket: 'P1', job: 'build', lane: 'x', owner: 'me' }));
  db.kv(`${PLACE}P1#1`, 'remote');
  db.moveRun('P1#1', ['running'], 'done');
  const keys = db.kvKeys('');
  assert.equal(burstTick(db, burstOf(undefined)), null);
  assert.deepEqual(db.kvKeys(''), keys, 'the counter writes nothing');
  assert.deepEqual(cellView(db, { remote, total, burst: null }), before, 'the cell view has no burst field');
  assert.equal('burst' in cellView(db, { remote, total }), false);
  assert.equal(placeRun(db, db.ticket('P1'), { remote, total }), 'remote');
  // With a block, the cell view shows the burst (none open yet).
  assert.equal(cellView(db, { remote, total, burst: burstOf({}, now) }).burst, null);
});
