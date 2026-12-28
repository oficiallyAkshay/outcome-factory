// remoteSlots.railwayOnly loads, and the sheets read it, but it places nothing: a run of a named repository goes by the one rule (the
// other machine, a Railway cell, this machine), and capability is found by trying. A repository not named is placed the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, roomHere, roomFar } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { needsOf } from '../src/needs.mjs';
import { CELL } from '../src/burst.mjs';
import { refuseRepoKeys } from '../src/config.mjs';
import { engineSheet, composed, fromRunner } from '../src/sheets.mjs';

const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['bench', 'plain'], railwayOnly: ['bench'] });
const total = 6;
const ticket = (db, id, repo) => { db.upsertTicket({ id, source: 'test', job: 'build', repo, labels: [] }); return db.ticket(id); };
const run = (db, id) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 600_000, runbook: build })); return db.run(`${id}#1`); };
const cell = (db, up = true) => db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: up ? 'up' : 'starting', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));

test('a new pick of a Railway-only repository goes to the other machine first, as any pick', () => {
  const db = open(':memory:'), t = ticket(db, 'B1', 'bench');
  assert.equal(seats(db, { remote, total })(t), 'remote');
  assert.equal(seats(db, { remote, total }).only(t), false);
  cell(db);
  assert.equal(seats(db, { remote, total })(t), 'remote');
});

test('a repository that is not named, or not listed, is placed the same way', () => {
  const db = open(':memory:'), t = ticket(db, 'P1', 'plain');
  assert.equal(seats(db, { remote, total })(t), 'remote');
  assert.deepEqual(needsOf(db, t, remote), []);
  const own = ticket(db, 'O1', 'other');
  assert.equal(seats(db, { remote, total })(own), 'remote');
});

test('old marks place nothing: the picks fill the other machine, then the Railway cell, and never this machine', () => {
  const db = open(':memory:'), t = ticket(db, 'B1', 'bench');
  db.kv('here:B1', 'its job runner refused the step (x)');
  db.kv('nocell:B1', 'the cell refused the job');
  cell(db);
  const seat = seats(db, { remote, total });
  assert.deepEqual([seat(t), seat(ticket(db, 'P1', 'plain')), seat(ticket(db, 'P2', 'plain')), seat(ticket(db, 'P3', 'plain'))], ['remote', 'remote', 'burst', null]);
});

test('a resume, a hand back and a lost cell: a run takes a local cell only once the rule leaves it this machine', () => {
  const db = open(':memory:');
  ticket(db, 'B1', 'bench');
  const r = run(db, 'B1');
  assert.equal(roomHere(db, r, { remote, total }), false); // a resume or a restart with no place: the other machine comes first
  db.kv(`${PLACE}${r.id}`, 'remote'); // handed back to the other machine
  assert.equal(roomFar(db, r, { remote }), true);
  db.kvDelete(`${PLACE}${r.id}`);
  assert.equal(seats(db, { remote, total }).hold('local'), 'local'); // a plain run's hold is unchanged
  db.kvJson(`failedat:${r.id}`, [{ at: 'other', why: 'its job was refused' }]);
  assert.equal(roomHere(db, r, { remote, total }), true, 'no Railway cell is in the settings: this machine is next');
  cell(db);
  assert.equal(roomHere(db, r, { remote, total }), false, 'a Railway cell is up: it is next');
});

test('the other machine and the engine sheets do not list a Railway-only repository; a cell sheet does', () => {
  const ctx = { far: remote, repoKeys: ['bench', 'plain'], repoNames: {}, version: 'v1', platform: 'linux' };
  assert.deepEqual(engineSheet(ctx).repos, ['plain', 'none']);
  assert.deepEqual(composed('other Mac', { ...ctx }).repos, ['plain']);
  assert.ok(composed('cell', { ...ctx }).repos.includes('bench'));
  assert.ok(fromRunner({ os: 'mac', repos: ['bench', 'plain'], minutes: null, browser: true, board: true, rewrite: true, vault: true, build: 'x' }, 'other Mac', ctx).repos.every(k => k !== 'bench'));
});

test('a Railway-only name that is no key of the repositories is refused with its name', () => {
  const raw = { adapters: { repos: { plain: {} }, agent: { remoteSlots: { cmd: ['r'], slots: 1, repos: ['plain'], railwayOnly: ['ghost'] } } } };
  assert.throws(() => refuseRepoKeys(raw, {}), /railwayOnly names no repository of adapters.repos: ghost/);
  assert.doesNotThrow(() => refuseRepoKeys({ ...raw, adapters: { ...raw.adapters, repos: { plain: {}, ghost: {} } } }, {}));
});
