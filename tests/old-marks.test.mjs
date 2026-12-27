// The old placement marks are deleted at start and nothing reads them; `slots check --old-marks` counts what is left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { dropOldMarks, checkOldMarks, OLD_ROWS } from '../src/old-marks.mjs';
import { cellView } from '../src/place.mjs';
import { pinnedOf } from '../src/may-host.mjs';
import { staysHere } from '../adapters/agent/cells.mjs';
import { ENGINE, OTHER, hashOf } from '../src/sheets.mjs';
import { inputsHash } from '../src/tries.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';

const clock = { t: 1_800_000_000_000 };
const mk = () => open(':memory:', { now: () => clock.t });
const T = (id, over = {}) => ({ id, title: `Ticket ${id}`, source: 'test', job: 'build', repo: 'r', ...over });
const RB = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
const start = (db, id) => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'l', ttl: 60_000, runbook: RB })); return `${id}#1`; };
const far = remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] });
const sheet = (db, machine, over = {}) => { const b = { os: 'mac', repos: ['r'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'b1', ...over }; db.sheetPut({ machine, hash: hashOf(b), body: JSON.stringify(b), sent: true }); return hashOf(b); };

test('a board that holds each old row reads none of them after start, and a second start finds none', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const run = start(db, 'A-1');
  for (const p of OLD_ROWS) db.kv(`${p}A-1`, 'x');
  db.kv(`place:${run}`, 'here'); // the stays value
  assert.ok(checkOldMarks(db) >= OLD_ROWS.length + 1);
  assert.equal(dropOldMarks(db), OLD_ROWS.length + 1);
  for (const p of OLD_ROWS) assert.deepEqual(db.kvKeys(p), [], p);
  assert.equal(db.kv(`place:${run}`), null, 'the stays value is gone from the slot');
  assert.equal(staysHere(db, run), true, 'the run still stays on this machine, by its reason');
  assert.equal(dropOldMarks(db), 0);
  assert.equal(db.slotRuns().filter(r => r.slot === 'here').length, 0);
});

test('a run kept here by a failed pack build is free after start, and any other stay reason is kept', () => {
  const db = mk();
  for (const id of ['A-1', 'A-2']) { db.upsertTicket(T(id)); start(db, id); }
  db.kv('stayswhy:A-1#1', 'the pack could not be built: Command failed'); db.kv('cell:moved:A-1#1', '1');
  db.kv('stayswhy:A-2#1', 'its branch is rewritten');
  assert.equal(dropOldMarks(db), 1);
  assert.equal(staysHere(db, 'A-1#1'), false);
  assert.equal(db.kv('cell:moved:A-1#1'), null);
  assert.equal(staysHere(db, 'A-2#1'), true);
});

test('pinned is worked out from the check at each call, and an entry goes away when a sheet that can host the ticket arrives', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const t = db.ticket('A-1'), h = sheet(db, OTHER);
  db.tryOpen({ run: 'A-1#1', step: 'make', ticket: 'A-1', machine: OTHER, sheet: h, needs: [], inputs: inputsHash(db, t) });
  db.tryEnd(1, 'lacked', 'its job runner refused the step', 'ticket');
  const pinned = () => pinnedOf(db, far);
  assert.deepEqual(Object.keys(pinned()), ['lacked']);
  assert.equal(pinned().lacked[0].ticket, 'A-1');
  assert.match(pinned().lacked[0].lacks, /refused/);
  const view = cellView(db, { remote: far, total: 3 });
  assert.deepEqual(view.keptHere, { lacked: 1 });
  assert.equal(view.pinned.lacked[0].ticket, 'A-1');
  sheet(db, OTHER, { build: 'b2' }); // a new sheet: the lack of the old one no longer counts
  clock.t += 1000;
  assert.deepEqual(pinnedOf(db, far), {});
  assert.deepEqual(cellView(db, { remote: far, total: 3 }).pinned, {});
});

test('the old-marks check reads 1 or more for a try whose needs the second table derives and for a free slot with no refusal row', () => {
  const db = mk();
  db.upsertTicket(T('A-1', { labels: ['needs:signed-in-browser'] }));
  const run = start(db, 'A-1');
  const h = sheet(db, ENGINE, { browser: true });
  sheet(db, OTHER); // the other machine has no browser
  db.upsertTicket(T('B-1', { labels: ['needs:signed-in-browser'] })); // ready, and not running
  db.tryOpen({ run, step: 'make', ticket: 'A-1', machine: ENGINE, sheet: h, needs: [], inputs: 'x' }); // a needsOf that derived nothing recorded []
  const n = checkOldMarks(db, { free: [OTHER] });
  assert.ok(n >= 2, `one for the try, one for the free slot with no refusal row: ${n}`);
  db.refusalNote({ ticket: 'A-1', machine: OTHER, reason: 'it lacks signed-in-browser' });
  assert.equal(checkOldMarks(db, { free: [OTHER] }), 1, 'the refusal row takes the free-slot count away; the try still counts');
  assert.equal(checkOldMarks(open(':memory:', { now: () => clock.t })), 1, 'no try in the last 24 hours');
});

test('a side run and a runbook step need read as the engine recorded them, so a clean board counts 0', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  assert.ok(db.startRun({ id: 'A-1#proof-1', ticket: 'A-1', job: 'proof-check', lane: 'l', ttl: 60_000, runbook: RB }));
  const h = sheet(db, ENGINE, { browser: true, board: true });
  const runbooks = { build: { steps: [{ id: 'make', needs: ['desktop-app'] }] } };
  // The engine records the needs of the ticket's own job (here the runbook step's need), and the side run adds none of its own.
  db.tryOpen({ run: 'A-1#proof-1', step: 'make', ticket: 'A-1', machine: ENGINE, sheet: h, needs: ['desktop-app'], inputs: 'x' });
  db.refusalNote({ ticket: 'A-1', machine: OTHER, reason: 'x' });
  assert.equal(checkOldMarks(db, { free: [OTHER], settings: { runbooks } }), 0);
  assert.ok(checkOldMarks(db, { free: [OTHER] }) >= 1, 'without the runbook the second table differs');
});
