// What once decided where a ticket may run (what a place has, the needs of the ticket, the lacked tries, the machine sheets, the refusal
// rows) places nothing now: one rule reads only the settings, the holds of each place, its free slots and the places this run failed on
// (adapters/agent/cells.mjs placesLeft). The holds of a machine still hold. The names are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { placeRun, railwayFits } from '../src/place.mjs';
import { CELL } from '../src/burst.mjs';
import { DOWN, remoteOf } from '../adapters/agent/remote.mjs';
import { OTHER, cellName, hashOf } from '../src/sheets.mjs';

const clock = { t: 1_800_000_000_000 };
const far = remoteOf({ cmd: ['runner'], slots: 2, repos: ['alpha'], timeoutMin: 90 }), total = 4;
function mk({ cell = true } = {}) {
  const db = open(':memory:', { now: () => clock.t });
  if (cell) db.kvJson(`${CELL}c1`, { id: 'c1', state: 'up', url: 'http://c1.invalid', run: null, ref: 'abc' });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open', title: 'T-1', repo: 'alpha', labels: ['needs:signed-in-browser'] });
  return db;
}
const sent = (db, machine, over = {}) => {
  const body = { os: 'linux', repos: ['alpha'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'r1', ...over };
  db.sheetPut({ machine, hash: hashOf(body), body: JSON.stringify(body), sent: true });
  return hashOf(body);
};

test('what a ticket needs and what a place has place nothing: a ticket with a need only this machine has goes to the other machine first', () => {
  const db = mk();
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total }), 'remote');
  assert.equal(railwayFits(db, db.ticket('T-1'), far), true, 'a Railway cell is left to it too');
});

test('a sheet that lacks a thing and a lacked try of an earlier version refuse nothing', () => {
  const db = mk(), h = sent(db, OTHER), c = sent(db, cellName('c1'));
  for (const [machine, sheet] of [[OTHER, h], [cellName('c1'), c]]) {
    const id = db.tryOpen({ run: 'T-1#0', step: 'make', ticket: 'T-1', machine, sheet, needs: ['signed-in-browser'], inputs: 'x' });
    db.tryEnd(id, 'lacked', 'it needs the engine', 'ticket');
  }
  assert.equal(db.lackedTries('T-1', null).length, 2, 'the tries stay as history');
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total }), 'remote');
  assert.deepEqual(db.refusalRows(), [], 'no refusal row is written');
});

test('a hold of the machine still holds: the other machine down sends the run to a Railway cell, and with none it waits', () => {
  const db = mk();
  db.kv(DOWN, clock.t + 60_000);
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total }), 'burst');
  const bare = mk({ cell: false });
  bare.kv(DOWN, clock.t + 60_000);
  assert.equal(placeRun(bare, bare.ticket('T-1'), { remote: far, total }), null, 'a place that is down is no failure: it waits, and this machine is not taken');
  assert.equal(placeRun(db, db.ticket('T-1'), { remote: far, total, held: 'load' }), 'burst', 'over its load guard holds the same way');
});
