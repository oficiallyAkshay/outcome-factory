// The old placement marks are deleted at start and nothing reads them; `slots check --old-marks` counts what is left. One rule places
// each run (adapters/agent/cells.mjs placesLeft): no stay mark, bound mark, need row, sheet or lacked try holds one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { dropOldMarks, checkOldMarks, OLD_ROWS } from '../src/old-marks.mjs';
import { cellView, placeRun } from '../src/place.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';
import { ENGINE, OTHER, hashOf } from '../src/sheets.mjs';
import { inputsHash } from '../src/tries.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { routedAgent } from '../src/engine.mjs';
import { tmpdir } from 'node:os';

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
  for (const p of ['stayswhy:', 'boundhere:', 'need:', 'needlog:']) assert.ok(OLD_ROWS.includes(p), p);
  for (const p of OLD_ROWS) db.kv(`${p}A-1`, 'x');
  db.kv(`place:${run}`, 'here'); // the stays value
  assert.ok(checkOldMarks(db) >= OLD_ROWS.length + 1);
  assert.equal(dropOldMarks(db), OLD_ROWS.length + 1);
  for (const p of OLD_ROWS) assert.deepEqual(db.kvKeys(p), [], p);
  assert.equal(db.kv(`place:${run}`), null, 'the stays value is gone from the slot');
  assert.deepEqual(failedAt(db, run), [], 'the run failed nowhere: the rule places it from the start');
  assert.equal(dropOldMarks(db), 0);
  assert.equal(db.slotRuns().filter(r => r.slot === 'here').length, 0);
});

test('every stay and bound mark goes at start, whatever its reason, with the mark that made its run wait', () => {
  const db = mk();
  for (const id of ['A-1', 'A-2', 'A-3']) { db.upsertTicket(T(id)); start(db, id); }
  db.kv('stayswhy:A-1#1', 'the pack could not be built: Command failed'); db.kv('cell:moved:A-1#1', '1');
  db.kv('stayswhy:A-2#1', 'its job was refused: [cell] unknown argument --secret-env'); db.kv('boundhere:A-2#1', '1'); db.kv('cell:moved:A-2#1', '1');
  db.kv('stayswhy:A-3#1', 'its branch is rewritten'); db.kv('boundhere:A-3#1', '1');
  assert.equal(dropOldMarks(db), 5);
  for (const id of ['A-1#1', 'A-2#1', 'A-3#1']) {
    assert.deepEqual([db.kv(`stayswhy:${id}`), db.kv(`boundhere:${id}`), db.kv(`cell:moved:${id}`)], [null, null, null], id);
    assert.equal(placeRun(db, db.ticket(id.slice(0, 3)), { remote: far, total: 3, run: id }), 'remote', `${id} goes to the first place`);
  }
  assert.equal(dropOldMarks(db), 0);
});

test('the cells view holds empty pinned and kept-here lists: no sheet and no lacked try keeps a ticket on this machine', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const t = db.ticket('A-1'), h = sheet(db, OTHER);
  db.tryOpen({ run: 'A-1#1', step: 'make', ticket: 'A-1', machine: OTHER, sheet: h, needs: [], inputs: inputsHash(db, t) });
  db.tryEnd(1, 'lacked', 'its job runner refused the step', 'ticket');
  const view = cellView(db, { remote: far, total: 3 });
  assert.deepEqual([view.pinned, view.keptHere], [{}, {}], 'both stay, always empty, for the readers that check they are there');
  assert.equal(placeRun(db, t, { remote: far, total: 3 }), 'remote');
});

test('the old-marks check reads 1 or more for a try whose needs the second table derives, and no sheet or refusal row counts', () => {
  const db = mk();
  db.upsertTicket(T('A-1', { labels: ['needs:signed-in-browser'] }));
  const run = start(db, 'A-1');
  const h = sheet(db, ENGINE, { browser: true });
  sheet(db, OTHER); // the other machine has no browser: no count, a sheet places nothing
  db.upsertTicket(T('B-1', { labels: ['needs:signed-in-browser'] })); // ready, and not running
  db.tryOpen({ run, step: 'make', ticket: 'A-1', machine: ENGINE, sheet: h, needs: [], inputs: 'x' }); // a needsOf that derived nothing recorded []
  assert.equal(checkOldMarks(db), 1, 'one for the try');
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
  assert.equal(checkOldMarks(db, { settings: { runbooks } }), 0);
  assert.ok(checkOldMarks(db) >= 1, 'without the runbook the second table differs');
});

test('the check reads what counted when a try began: a need note of an earlier version before it counts until an answer, and no name off the list', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const run = start(db, 'A-1');
  const tried = needs => { clock.t += 1000; db.tryEnd(db.tryOpen({ run, step: 'make', ticket: 'A-1', machine: ENGINE, needs, inputs: 'x' })?.id ?? db.triesOf(run).at(-1).id, 'done', null); clock.t += 1000; };
  const left = () => checkOldMarks(db);
  db.addEntry({ ticket: 'A-1', kind: 'note', key: 'needs:A-1:made-up-name', body: { text: 'x' } });
  tried([]);
  assert.equal(left(), 0, 'a name off the list is no need');
  clock.t += 1000;
  db.addEntry({ ticket: 'A-1', kind: 'note', key: 'needs:A-1:mac', body: { text: 'x' } });
  tried(['mac']);
  assert.equal(left(), 0);
  db.addEntry({ ticket: 'A-1', kind: 'answer', key: 'a:A-1:1', body: { choice: 'yes' } });
  tried([]);
  assert.equal(left(), 0, 'an answer after the note ends the need');
  tried(['mac']);
  assert.equal(left(), 1, 'a try with a need that no longer counted is still found');
});

test('a try of a review records the need of its kind of job', async () => {
  const db = mk();
  const agent = routedAgent({ r: { path: '/x', github: 'o/r' } }, { cwd: tmpdir(), run: async () => 'RESULT: {"status":"done","result":"ok"}', output: 'text', remoteSlots: { cmd: ['x'], slots: 1, repos: ['r'] } });
  agent.setRunbooks({ review: { id: 'review', steps: [{ id: 'judge', kind: 'agent' }] } });
  db.upsertTicket(T('H-1', { job: 'review', repo: null }));
  assert.ok(db.startRun({ id: 'H-1#1', ticket: 'H-1', job: 'review', lane: 'l', ttl: 60_000, runbook: { id: 'review', steps: [{ id: 'judge', kind: 'agent' }] } }));
  await agent.run({ db, run: 'H-1#1', step: { id: 'judge' }, ticket: db.ticket('H-1'), outputs: {} }).catch(() => null);
  assert.deepEqual(db.triesOf('H-1#1').map(t => t.needs), [['board-data']]);
});
