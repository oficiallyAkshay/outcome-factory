// A rewritten branch pins no run to this machine: the next run is offered a remote place first (adapters/agent/cells.mjs mustHereOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { failPlace, placesLeft, mustHereOf } from '../adapters/agent/cells.mjs';
import { REWRITE_WHY } from '../adapters/agent/remote.mjs';
import { recordRoute, hereList, hereSkips } from '../src/route-order.mjs';
import { farKey, homeKey, cellsKey } from '../adapters/hosts.mjs';

const setup = t => {
  const home = mkdtempSync(join(tmpdir(), 'of-rw-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = open(join(home, 'w.db'));
  t.after(() => db.close());
  db.upsertTicket({ id: 'p1', source: 'test', job: 'build', repo: 'far' });
  assert.ok(db.startRun({ id: 'p1#1', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  db.moveRun('p1#1', ['running'], 'cancelled');
  assert.ok(db.startRun({ id: 'p1#2', ticket: 'p1', job: 'build', lane: 'x', owner: 'me' }));
  return db;
};
const remote = { slots: 1, has: { here: [], other: [], cells: [] } };

test('a rewritten branch keeps the ticket\'s next run on a remote place, and the check counts a start here', t => {
  const db = setup(t);
  failPlace(db, 'p1#1', REWRITE_WHY, remote, { at: 'other', moved: true });
  assert.equal(mustHereOf(db, 'p1#2'), null);
  assert.equal(placesLeft(db, 'p1#2', { slots: 1, has: {} })[0], 'other');
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 1);
});

test('a ticket with a free remote slot and no rewrite never goes here first, and a skip there is counted', t => {
  const db = setup(t);
  assert.equal(mustHereOf(db, 'p1#2'), null);
  assert.ok(placesLeft(db, 'p1#2', { slots: 1, has: {} })[0] !== 'here');
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 1);
});
