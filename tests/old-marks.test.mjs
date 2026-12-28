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
import { recordNeed, dropNeeds } from '../src/needs.mjs';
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

test('a run kept here because a command refused the granted sign-ins is free after start: it may go to the other places again', () => {
  const db = mk();
  for (const id of ['A-1', 'A-2']) { db.upsertTicket(T(id)); start(db, id); }
  db.kv('stayswhy:A-1#1', 'its job was refused: [cell] unknown argument --secret-env'); db.kv('boundhere:A-1#1', '1'); db.kv('cell:moved:A-1#1', '1');
  db.kv('stayswhy:A-2#1', 'its job was refused: the brief asks to push to branch x'); db.kv('boundhere:A-2#1', '1');
  assert.equal(dropOldMarks(db), 1);
  assert.equal(staysHere(db, 'A-1#1'), false);
  assert.equal(db.kv('boundhere:A-1#1'), null, 'it is bound here no more');
  assert.equal(db.kv('cell:moved:A-1#1'), null);
  assert.equal(staysHere(db, 'A-2#1'), true, 'any other refusal keeps its run here');
  assert.equal(db.kv('boundhere:A-2#1'), '1');
  assert.equal(dropOldMarks(db), 0);
});

test('a ticket barred from a place because a command refused the granted sign-ins may go there again after start', () => {
  const db = mk();
  for (const id of ['A-1', 'A-2']) db.upsertTicket(T(id));
  const h = sheet(db, OTHER);
  const lack = (id, why) => { const n = db.tryOpen({ run: `${id}#1`, step: 'make', ticket: id, machine: OTHER, sheet: h, needs: [], inputs: inputsHash(db, db.ticket(id)) }); db.tryEnd(n?.id ?? n, 'lacked', why, 'ticket'); };
  lack('A-1', '[cell] unknown argument --secret-env');
  lack('A-2', 'the brief asks to push to branch x');
  assert.deepEqual(pinnedOf(db, far).lacked.map(x => x.ticket).sort(), ['A-1', 'A-2']);
  assert.equal(dropOldMarks(db), 1);
  assert.deepEqual(pinnedOf(db, far).lacked.map(x => x.ticket), ['A-2'], 'any other refusal still bars its ticket');
  assert.equal(db.lackedTries('A-1', 'make').length, 0);
  assert.equal(dropOldMarks(db), 0);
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

test('the check reads what counted when a try began: a need named again after an answer, one dropped, and no name off the list', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  const run = start(db, 'A-1');
  const tried = needs => { clock.t += 1000; db.tryEnd(db.tryOpen({ run, step: 'make', ticket: 'A-1', machine: ENGINE, needs, inputs: 'x' })?.id ?? db.triesOf(run).at(-1).id, 'done', null); clock.t += 1000; };
  const left = () => checkOldMarks(db, { free: [] });
  db.addEntry({ ticket: 'A-1', kind: 'note', key: 'needs:A-1:made-up-name', body: { text: 'x' } });
  tried([]);
  assert.equal(left(), 0, 'a name off the list is no need');
  recordNeed(db, 'A-1', ['mac'], { step: 'make' });
  tried(['mac']);
  db.addEntry({ ticket: 'A-1', kind: 'answer', key: 'a:A-1:1', body: { choice: 'yes' } });
  dropNeeds(db, () => false);
  tried([]);
  recordNeed(db, 'A-1', ['mac'], { step: 'make' }); // the same list: no second note
  tried(['mac']);
  db.upsertTicket(T('A-1', { title: 'Another title' }));
  dropNeeds(db, () => false);
  tried([]);
  assert.equal(left(), 0);
  tried(['mac']);
  assert.equal(left(), 1, 'a try with a need that no longer counted is still found');
  clock.t += 3 * 86_400_000;
  dropNeeds(db, () => false);
  assert.equal(db.kv('needlog:A-1'), null, 'the log goes away two days after the last need ended');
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
