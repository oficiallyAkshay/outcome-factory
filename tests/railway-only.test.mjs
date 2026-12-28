// A repository named in remoteSlots.railwayOnly runs only on a Railway cell and waits when none is free: at a new pick, a
// resume, a hand back and when its cell is lost or refuses the job. A repository not named is placed as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { seats, roomHere, roomFar, railwayFits } from '../src/place.mjs';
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

test('a new pick of a Railway-only repository waits for a cell though the other machine and this one have free slots', () => {
  const db = open(':memory:'), t = ticket(db, 'B1', 'bench');
  assert.equal(seats(db, { remote, total })(t), null);
  assert.equal(seats(db, { remote, total }).only(t), false);
  assert.match(seats(db, { remote, total }).why(t), /^needs repo:bench, which only a Railway cell has, and no slot is free there/);
  cell(db);
  assert.equal(seats(db, { remote, total })(t), 'burst');
});

test('a repository that is not named is placed as before', () => {
  const db = open(':memory:'), t = ticket(db, 'P1', 'plain');
  assert.equal(seats(db, { remote, total })(t), 'remote');
  assert.deepEqual(needsOf(db, t, remote), []);
  const own = ticket(db, 'O1', 'other');
  assert.equal(seats(db, { remote, total })(own), 'local');
});

test('a mark that keeps a ticket here, or a refused cell job, never sends a Railway-only ticket to a machine', () => {
  const db = open(':memory:'), t = ticket(db, 'B1', 'bench');
  db.kv('here:B1', 'its job runner refused the step (x)');
  db.kv('nocell:B1', 'the cell refused the job');
  cell(db);
  assert.equal(railwayFits(db, t, remote), true);
  assert.equal(seats(db, { remote, total })(t), 'burst');
  const plain = seats(db, { remote, total }), p = ticket(db, 'P1', 'plain');
  assert.deepEqual([plain(p), plain(p)], ['burst', 'remote']); // a plain ticket may use the other machine when the cell is taken
});

test('a resume, a hand back and a lost cell: a Railway-only run takes no local cell and no remote slot', () => {
  const db = open(':memory:'), t = ticket(db, 'B1', 'bench'), r = run(db, 'B1');
  assert.equal(roomHere(db, r, { remote, total }), false); // a resume or a restart with no place
  db.kv(`${PLACE}${r.id}`, 'remote'); // handed back to the other machine
  assert.equal(roomFar(db, r, { remote }), false);
  db.kvDelete(`${PLACE}${r.id}`);
  assert.equal(seats(db, { remote, total }).hold('local'), 'local'); // a plain run's hold is unchanged
  db.kv(`${PLACE}${r.id}`, 'burst:svc-gone'); // its cell is lost: the place stays a Railway one
  assert.equal(roomHere(db, r, { remote, total }), true);
  const p = ticket(db, 'P1', 'plain'), pr = run(db, 'P1');
  assert.equal(roomHere(db, pr, { remote, total }), false); // a run that another place may host leaves this Mac
  assert.ok(p);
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
