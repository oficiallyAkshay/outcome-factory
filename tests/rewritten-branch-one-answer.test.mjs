// A ticket whose branch is rewritten needs this machine for every run it has: the router places the next run here at once, and
// `slots check --here-only` does not count that start. Both read one rule (adapters/agent/cells.mjs mustHereOf).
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

test('a rewritten branch sends the ticket\'s next run here, and the check does not count that start', t => {
  const db = setup(t);
  failPlace(db, 'p1#1', REWRITE_WHY, remote, { at: 'other', moved: true });
  assert.equal(mustHereOf(db, 'p1#2'), 'branch-rewritten');
  assert.deepEqual(placesLeft(db, 'p1#2', { slots: 1, has: {} }).filter(p => p === 'other'), [], 'never the other machine');
  assert.deepEqual(placesLeft(db, 'p1#2', { slots: 0, has: {} }), ['here']);
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 0);
  assert.equal(hereList(db, 24)[0]?.must, 'branch-rewritten');
});

test('a ticket with a free remote slot and no rewrite never goes here first, and a skip there is counted', t => {
  const db = setup(t);
  assert.equal(mustHereOf(db, 'p1#2'), null);
  assert.ok(placesLeft(db, 'p1#2', { slots: 1, has: {} })[0] !== 'here');
  recordRoute(db, { run: 'p1#2', ticket: 'p1', kind: 'start', took: homeKey(), could: [farKey(), homeKey()] });
  assert.equal(hereSkips(db, 24), 1);
});
