// The burst settings (adapters.agent.burst, src/burst.mjs): checked at start, a fault names its field; no block, no change.
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { burstOf, burstTick } from '../src/burst.mjs';
import { assertValid } from '../src/schema.mjs';
import { RAILWAY } from './fixtures/railway-stand-in.mjs';
import { placeRun, cellView } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const now = Date.parse('2026-12-22T12:00:00Z');

test('`cells` over `maxCells`, a bad number or a past `endsAt` is refused with its field name', () => {
  assert.deepEqual(burstOf({}, now), { cells: 4, maxCells: 4, idleMinutes: 20, maxDollarsPerHour: 5, dollarsPerCellHour: 0.11, endsAt: Date.parse('2027-01-03T19:00:00-05:00') });
  for (const cells of [0, 2.5, '4', -1]) assert.throws(() => burstOf({ cells }, now), /adapters\.agent\.burst\.cells must be a whole number/);
  assert.throws(() => burstOf({ cells: 5 }, now), /adapters\.agent\.burst\.cells \(5\) is over adapters\.agent\.burst\.maxCells \(4\)/);
  assert.throws(() => burstOf({ cells: 4, maxCells: 3 }, now), /burst\.cells/);
  assert.throws(() => burstOf({ endsAt: '2026-12-01T00:00:00Z' }, now), /adapters\.agent\.burst\.endsAt .* is in the past/);
  assert.throws(() => burstOf({ endsAt: 'soon' }, now), /adapters\.agent\.burst\.endsAt must be an ISO time/);
  assert.throws(() => burstOf({ idleMinutes: 0 }, now), /burst\.idleMinutes/);
  assert.throws(() => burstOf({ maxDollarsPerHour: -1 }, now), /burst\.maxDollarsPerHour/);
});

test('the live settings file passes the settings check', () => {
  // docs/reference/burst-live.json: the burst block of the live engine, without the Railway ids (they stay in the engine's own config).
  const live = JSON.parse(readFileSync(new URL('../docs/reference/burst-live.json', import.meta.url), 'utf8'));
  const s = burstOf(live, now);
  assert.equal('after' in live, false, 'no run count opens the burst');
  assert.deepEqual([s.cells, s.maxCells, s.idleMinutes], [4, 4, 20]);
  assert.equal(new Date(s.endsAt).toISOString(), '2027-01-04T00:00:00.000Z', 'Jan 3, 7 PM Eastern');
  // The cap is the price of every cell running for one hour, and no more than a cent above it.
  const full = s.maxCells * s.dollarsPerCellHour;
  assert.ok(s.maxDollarsPerHour >= full && s.maxDollarsPerHour < full + 0.011, `maxDollarsPerHour (${s.maxDollarsPerHour}) is not the price of ${s.maxCells} cells for an hour (${full})`);
  // The config check takes the same block with its Railway part: the engine starts with it.
  assert.doesNotThrow(() => assertValid('config', { adapters: { agent: { secretVaults: ['Builds'], burst: { ...live, railway: RAILWAY } } } }));
  assert.equal(burstOf({ ...live, railway: RAILWAY }, now).railway.service, 'svc-template');
  // The rehearsal settings pass too: 2 cells, $1 an hour. A config that still holds `after` from an earlier version starts too.
  assert.deepEqual((({ cells, maxDollarsPerHour }) => [cells, maxDollarsPerHour])(burstOf({ ...live, cells: 2, maxDollarsPerHour: 1 }, now)), [2, 1]);
  assert.doesNotThrow(() => assertValid('config', { adapters: { agent: { burst: { ...live, after: 5 } } } }));
  assert.doesNotThrow(() => burstOf({ ...live, after: 5 }, now));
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
  // With a block, the cell view shows the burst (none open before the first tick).
  assert.equal(cellView(db, { remote, total, burst: burstOf({}, now) }).burst, null);
});

test('burst.railway.upload names the repository and paths of the cell code', () => {
  const r = { project: 'p', environment: 'e', service: 's', token: { vault: 'V', item: 'I', field: 'f' } };
  const b = burstOf({ endsAt: '2099-01-01T00:00:00Z', railway: { ...r, upload: { repo: '/made/up', paths: ['a', 'b'] } } });
  assert.deepEqual(b.railway.upload, { repo: '/made/up', paths: ['a', 'b'], ref: 'origin/main' });
  assert.throws(() => burstOf({ endsAt: '2099-01-01T00:00:00Z', railway: { ...r, upload: { repo: '/made/up', paths: [] } } }), /upload must name \{ repo, paths \}/);
});
