// A slot of the engine machine goes only to a run that failed on the other places, or when the settings hold neither
// (adapters/agent/cells.mjs placesLeft). Every other run waits, also while the other places are full, down or held. The setting
// remoteSlots.thisMachine loads and is not read: with it or without it the rule is the same, and no need of a ticket makes it here-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, roomHere } from '../src/place.mjs';
import { remoteOf, PLACE, DOWN } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { whyView } from '../src/slot-reasons.mjs';

const settings = { cmd: ['runner'], slots: 1, repos: ['app'] };
const kept = remoteOf({ ...settings, thisMachine: 'needed' }), any = remoteOf(settings), total = 3;
const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const ticket = (db, id, more = {}) => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'app', labels: [], ...more }); return db.ticket(id); };
const run = (db, id) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 600_000, runbook: build })); return db.run(`${id}#1`); };
const fill = db => { ticket(db, 'F1'); db.kv(`${PLACE}${run(db, 'F1').id}`, 'remote'); };

test('a ticket waits while the other machine is full, down or held, with the old setting or without it', () => {
  for (const remote of [kept, any]) {
    const db = open(':memory:'), t = ticket(db, 'A1');
    assert.equal(seats(db, { remote, total })(t), 'remote');
    assert.equal(seats(db, { remote, total, held: 'load' })(t), null);
    db.kv(DOWN, db.now() + 60_000);
    assert.equal(seats(db, { remote, total })(t), null);
    db.kvDelete(DOWN);
    fill(db);
    assert.equal(seats(db, { remote, total })(t), null);
  }
  assert.equal('thisMachine' in kept, false, 'the setting is not read');
});

test('no need, repository or step limit makes a new ticket take a local slot', () => {
  const db = open(':memory:');
  fill(db);
  const seat = () => seats(db, { remote: any, total });
  assert.equal(seat()(ticket(db, 'B1', { labels: ['needs:board-data'] })), null);
  assert.equal(seat()(ticket(db, 'B2', { repo: 'elsewhere' })), null);
  assert.equal(seat()(ticket(db, 'B3'), false, 500 * 60_000), null);
  assert.equal(seat().only(db.ticket('B1')), false);
});

test('a run that failed on the other machine takes a local slot while no Railway cell is in the settings', () => {
  const db = open(':memory:'), t = ticket(db, 'M1', { labels: ['needs:mac'] });
  fill(db);
  const r = run(db, 'M1');
  assert.equal(seats(db, { remote: any, total })(t, false, 0, r.id), null);
  db.kvJson(`failedat:${r.id}`, [{ at: 'other', why: 'it needs engine' }]);
  assert.equal(seats(db, { remote: any, total })(t, false, 0, r.id), 'local');
});

test('a place with 0 slots is not in the settings, and a Railway cell counts as a place', () => {
  const none = { ...any, slots: 0 };
  const db = open(':memory:'), t = ticket(db, 'C1');
  assert.equal(seats(db, { remote: none, total })(t), 'local');
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'starting', url: null, startedAt: db.now(), run: null }));
  assert.equal(seats(db, { remote: none, total })(t), null, 'it waits for the cell');
});

test('a run here goes on here only once the rule leaves it this machine', () => {
  const db = open(':memory:');
  ticket(db, 'D1');
  const r = run(db, 'D1');
  assert.equal(roomHere(db, r, { remote: any, total }), false);
  db.kvJson(`failedat:${r.id}`, [{ at: 'other', why: 'x' }]);
  assert.equal(roomHere(db, r, { remote: any, total }), true);
});

test('a free local slot does not say that a ticket the other machine may run starts there', () => {
  const db = open(':memory:');
  ticket(db, 'E1');
  const free = remote => whyView(db, { view: { local: [null] }, explain: () => ({ code: 'slots-full', text: 'waits' }), remote }).free[0].code;
  assert.equal(free(null), 'starts-next', 'with no remote slots every ticket runs here');
  assert.equal(free(any), 'none-may-run-here');
  assert.equal(free(kept), 'none-may-run-here');
});
