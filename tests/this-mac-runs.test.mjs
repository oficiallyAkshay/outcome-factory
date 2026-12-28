// This Mac takes only work no other place can host: a ticket the Production Mac or a Railway cell can host never takes a slot here, full or free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, roomHere, goOn } from '../src/place.mjs';
import { remoteOf, PLACE, DOWN } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { whyView } from '../src/slot-reasons.mjs';
import { checkHereOnly } from '../src/here-only.mjs';
import { BOUND } from '../adapters/agent/remote.mjs';
import { readFileSync } from 'node:fs';
import { openTry } from '../src/tries.mjs';
import { ENGINE, OTHER } from '../src/sheets.mjs';

const settings = { cmd: ['runner'], slots: 1, repos: ['app'] };
const kept = remoteOf(settings), total = 3;
const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const ticket = (db, id, more = {}) => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'app', labels: [], ...more }); return db.ticket(id); };
const run = (db, id) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 600_000, runbook: build })); return db.run(`${id}#1`); };
const fill = db => { ticket(db, 'F1'); db.kv(`${PLACE}${run(db, 'F1').id}`, 'remote'); };

test('a ticket another machine can run waits while that machine is full, down or held', () => {
  const db = open(':memory:'), t = ticket(db, 'A1');
  assert.equal(seats(db, { remote: kept, total })(t), 'remote');
  assert.equal(seats(db, { remote: kept, total, held: 'load' })(t), null);
  db.kv(DOWN, db.now() + 60_000);
  assert.equal(seats(db, { remote: kept, total })(t), null);
  db.kvDelete(DOWN);
  fill(db);
  assert.equal(seats(db, { remote: kept, total })(t), null);
});

test('a ticket only this machine can run takes a local slot', () => {
  const db = open(':memory:');
  fill(db);
  const seat = () => seats(db, { remote: kept, total });
  assert.equal(seat()(ticket(db, 'B1', { labels: ['needs:board-data'] })), 'local');
  assert.equal(seat()(ticket(db, 'B2', { repo: 'elsewhere' })), 'local');
  assert.equal(seat()(ticket(db, 'B3'), false, 500 * 60_000), 'local'); // a step past the longest job elsewhere
  assert.equal(seat().needed(db.ticket('B1')), true);
});

test('a ticket that needs a Mac goes to the other Mac, and waits for it rather than take a slot here', () => {
  const db = open(':memory:'), t = ticket(db, 'M1', { labels: ['needs:mac'] });
  assert.equal(seats(db, { remote: kept, total })(t), 'remote');
  fill(db);
  assert.equal(seats(db, { remote: kept, total })(t), null);
  assert.equal(seats(db, { remote: kept, total })(ticket(db, 'M2', { labels: ['needs:mac', 'needs:engine'] })), 'local');
});

test('a place with 0 slots can run nothing, and a Railway cell counts as a place that can', () => {
  const none = { ...kept, slots: 0 };
  const db = open(':memory:'), t = ticket(db, 'C1');
  assert.equal(seats(db, { remote: none, total })(t), 'local');
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'starting', url: null, startedAt: db.now(), run: null }));
  assert.equal(seats(db, { remote: none, total })(t), null);
});

test('a go-on of a run that can move leaves this Mac; one that cannot move goes on here', () => {
  const db = open(':memory:');
  ticket(db, 'D1');
  assert.equal(roomHere(db, run(db, 'D1'), { remote: kept, total: 9 }), false);
  assert.equal(goOn(db, db.run('D1#1'), { remote: kept, total: 9 }, () => true), false);
  ticket(db, 'D2', { labels: ['needs:board-data'] });
  assert.equal(roomHere(db, run(db, 'D2'), { remote: kept, total: 9 }), true);
  ticket(db, 'D3');
  db.kv(`${BOUND}${run(db, 'D3').id}`, 1);
  assert.equal(roomHere(db, db.run('D3#1'), { remote: kept, total: 9 }), true);
});

test('the setting thisMachine is gone', () => {
  assert.equal(JSON.stringify(JSON.parse(readFileSync(new URL('../schemas/config.json', import.meta.url)))).includes('thisMachine'), false);
  assert.equal('thisMachine' in remoteOf({ ...settings, thisMachine: 'any' }), false);
});

test('the wait reason of a ticket names the place it waits for', () => {
  const text = readFileSync(new URL('../src/router.mjs', import.meta.url), 'utf8');
  assert.match(text, /waits for a free slot on the Production Mac or on Railway: this Mac takes only work no other place can host/);
});

test('slots check --here-only counts runs on this Mac that another place could have hosted', () => {
  const db = open(':memory:'), now = db.now();
  const ran = (id, machine, more) => { ticket(db, id, more); const r = run(db, id); openTry(db, { run: r.id, step: 'make', ticket: id, machine, needs: [] }); };
  ran('H1', ENGINE, { labels: ['needs:board-data'] }); // only here: clean
  ran('H2', OTHER); // ran elsewhere: clean
  assert.equal(checkHereOnly(db, { hours: 1, remote: kept, now }), 0);
  ran('H3', ENGINE); // could have run elsewhere: planted
  assert.equal(checkHereOnly(db, { hours: 1, remote: kept, now }), 1);
  ran('H4', ENGINE);
  assert.equal(checkHereOnly(db, { hours: 1, remote: kept, now }), 2);
  assert.equal(checkHereOnly(db, { hours: 1, remote: kept, now: now + 3 * 3600_000 }), 0);
});

test('a free local slot does not say that a ticket another machine can run starts there', () => {
  const db = open(':memory:');
  ticket(db, 'E1');
  const free = remote => whyView(db, { view: { local: [null] }, explain: () => ({ code: 'slots-full', text: 'waits' }), remote }).free[0].code;
    assert.equal(free(kept), 'none-may-run-here');
});
