// The first place, `burst` (src/place.mjs): a run takes a free burst cell before a slot of the other machine and before this
// machine, never a side job; with no free slot on either it waits. The owner's limit for each source applies at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeRun, cellView, takeCell, burstCells } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { CELL, LIMIT, WANT } from '../src/burst.mjs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), total = 2; // one remote slot, one local
const up = (db, id) => db.kv(`${CELL}${id}`, JSON.stringify({ id, state: 'up', url: `${id}.example.invalid`, startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
function hold(db, id, ticket, where, job = 'build') {
  db.upsertTicket({ id: ticket, source: 'test', job, repo: 'priv' });
  assert.ok(db.startRun({ id, ticket, job, lane: 'x', owner: 'me' }));
  if (where === 'remote') db.kv(`${PLACE}${id}`, 'remote');
  if (where === 'burst') assert.ok(takeCell(db, id));
}

test('placeRun gives a free burst cell first, then a production remote slot, never to a side job', () => {
  const { db, burst } = world();
  up(db, 'svc-1');
  db.upsertTicket({ id: 'T1', source: 'test', job: 'build', repo: 'priv' });
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), 'burst', 'the free cell comes first');
  db.upsertTicket({ id: 'M1', source: 'test', job: 'build', repo: 'priv', labels: ['needs:mac'] });
  assert.equal(placeRun(db, db.ticket('M1'), { remote, total }), 'burst', 'a need label changes nothing');
  hold(db, 'B0#1', 'B0', 'burst');
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), 'remote', 'the cell is taken: the other machine, never the local slot');
  db.moveRun('B0#1', ['running'], 'done');
  up(db, 'svc-1');
  hold(db, 'R1#1', 'R1', 'remote');
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), 'burst', 'the remote slot is full: a cell, never the local slot');
  hold(db, 'T1#1', 'T1', 'burst');
  assert.equal(db.kv(`${PLACE}T1#1`), 'burst:svc-1');
  assert.equal(burstCells(db)[0].run, 'T1#1');
  // A side job never takes a burst cell, even a free one.
  up(db, 'svc-2');
  db.upsertTicket({ id: 'S1', source: 'test', job: 'filing', repo: 'priv' });
  assert.equal(placeRun(db, db.ticket('S1'), { remote, total }), 'local');
  // A repository the remote slots do not list is placed the same way.
  db.upsertTicket({ id: 'O1', source: 'test', job: 'build', repo: 'other' });
  assert.equal(placeRun(db, db.ticket('O1'), { remote, total }), 'burst');
  // The cell view shows the third row: each cell with its run, or free.
  const v = cellView(db, { remote, total, burst });
  assert.deepEqual(v.burstCells.map(c => [c.cell, c.state, c.run?.run ?? null]), [['svc-1', 'up', 'T1#1'], ['svc-2', 'up', null]]);
  assert.deepEqual(v.limits, { remote: 1, burst: 4, maxCells: 4 });
  assert.equal(v.remote.length, 1);
});

test('with no free burst slot a ticket waits as today', () => {
  const { db } = world();
  hold(db, 'R1#1', 'R1', 'remote');
  hold(db, 'L1#1', 'L1', 'local');
  db.upsertTicket({ id: 'T1', source: 'test', job: 'build', repo: 'priv' });
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), null, 'no burst cell at all: it waits');
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'starting', startedAt: db.now(), run: null }));
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), null, 'a cell still starting is no slot');
  up(db, 'svc-1');
  hold(db, 'B1#1', 'B1', 'burst');
  assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), null, 'the one cell is taken: it waits');
});

test('each source has its own limit, changed with no restart; a lower limit lets running work finish', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    db.upsertTicket({ id: 'T1', source: 'test', job: 'build', repo: 'priv' });
    // Production: the limit set in the app wins over remoteSlots.slots at the next placement.
    db.kv(`${LIMIT}remote`, 0);
    assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), null, 'no remote slot: the open burst is the next place, and it waits for a cell');
    assert.equal(cellView(db, { remote, total, burst }).limits.remote, 0);
    db.kvDelete(`${LIMIT}remote`);
    assert.equal(placeRun(db, db.ticket('T1'), { remote, total }), 'remote');
    // Railway: a limit of 2 starts at most 2 cells, even with 4 tickets waiting.
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN });
    db.kv(`${LIMIT}burst`, 2);
    db.kv(WANT, 4);
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 2);
    tick(30_000);
    await p.tick(db, burst);
    hold(db, 'B1#1', 'B1', 'burst');
    // The limit drops to 0: the free cell stops at once, the cell with a run keeps it.
    db.kv(`${LIMIT}burst`, 0);
    db.kv(WANT, 0);
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => [c.state, c.run]), [['up', 'B1#1']]);
    assert.equal(s.ops('cellStart'), 2, 'nothing new starts');
  } finally { await s.close(); }
});

test('PUT /api/cells/limits sets each source on its own, and refuses a burst limit over maxCells', async () => {
  const { db, burst } = world();
  const srv = createApi(db, { lanes: [{ id: 'rest', catchAll: true, slots: 6 }], slots: 6, token: '', agent: { remoteSlots: remote, burst } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const put = b => fetch(`http://127.0.0.1:${srv.address().port}/api/cells/limits`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  try {
    let r = await put({ remote: 3 });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).limits, { remote: 3, burst: 4, maxCells: 4 });
    r = await put({ burst: 2 });
    assert.deepEqual((await r.json()).limits, { remote: 3, burst: 2, maxCells: 4 }, 'the remote limit stays as set');
    assert.equal(db.slotCount('railway'), 2, 'the one table holds the count');
    for (const [b, why] of [[{ burst: 5 }, /over maxCells \(4\)/], [{ remote: -1 }, /\$\.remote: below 0/], [{ remote: 1.5 }, /\$\.remote: expected integer/], [{ local: 2 }, /unknown limit: local/]]) {
      r = await put(b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.match((await r.json()).error, why);
    }
    r = await put({ remote: null, burst: null });
    assert.deepEqual((await r.json()).limits, { remote: 1, burst: 4, maxCells: 4 }, 'null goes back to the settings');
  } finally { srv.close(); }
});

test('the controller counts the tickets that wait for a cell, ticks the cells, and starts a waiting ticket on a cell that came up', async () => {
  const { db, burst } = world();
  const ticks = [];
  const cellsFake = { tick: async (d, b) => { ticks.push(Number(d.kv(WANT) ?? 0)); if (ticks.length === 2) up(d, 'svc-9'); assert.equal(b, burst); } };
  const BUILD = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };
  const adapters = { tracker: local({ db }), agent: { remoteSlots: remote, burst, cells: cellsFake, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  // A stream by label shares the machine total (2): a new pick goes to a burst cell, which the open burst adds, then to the other
  // machine; the local slot is for a run that failed there, so the other two wait for a cell.
  const c = createController(db, { lanes: [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }], slots: total, runbooks: { build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  for (const id of ['T1', 'T2', 'T3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
  await c.tick();
  const placed = () => db.openRuns().map(r => db.kv(`${PLACE}${r.id}`) ?? 'local').sort();
  assert.deepEqual(placed(), ['remote'], 'one remote; the other two wait');
  assert.equal(db.kv(WANT), '2', 'and are counted as waiting for a cell');
  await c.tick();
  assert.deepEqual(placed(), ['burst:svc-9', 'remote'], 'the cell came up on this tick: a waiting ticket takes it');
  assert.deepEqual(ticks, [0, 2]);
  assert.equal(db.kv(WANT), '1');
});

// Live, 2026-12-22: a burst opened on a full machine, two runs took its two cells, and both were withdrawn within 2 minutes ("the
// order changed"): the withdraw plan counted the machine total without the cells, so each run on a cell was one run too many.
// Its job process was killed with the job still open on the cell, and the cell stopped ("its run ended while its job still ran there").
test('a run on a burst cell is not withdrawn while the machine is full: its cell is a slot of its own', async () => {
  const { db, burst } = world();
  const cellsFake = { tick: async d => { if (!burstCells(d).length) up(d, 'svc-9'); } };
  const BUILD = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };
  const adapters = { tracker: local({ db }), agent: { remoteSlots: remote, burst, cells: cellsFake, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }], slots: total, runbooks: { build: BUILD }, code, waits, adapters });
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  for (const id of ['T1', 'T2', 'T3']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
  await c.tick();
  await c.tick();
  const placed = () => db.runsIn('running').map(r => db.kv(`${PLACE}${r.id}`) ?? 'local').sort();
  assert.deepEqual(placed(), ['burst:svc-9', 'remote']);
  for (let i = 0; i < 3; i++) await c.tick();
  assert.deepEqual(placed(), ['burst:svc-9', 'remote'], 'the run on the cell keeps running');
  assert.deepEqual(db.runsIn('cancelling', 'cancelled').map(r => r.end_reason), [], 'and no run is withdrawn');
});

// Live, 2026-12-22 (engine 0.76.29, three bursts in a row): the Mac was hot, a burst opened, and the start plan added the burst's
// cells to the total while no cell was up yet. The picks over the heat cap found no cell and started here, and the withdraw plan
// stopped them a second later, again on every tick (about 80 starts in 2 minutes). A pick the cells' room let in takes a cell or waits.
let said = 0;
const say = f => { writeFileSync(f, 'hot\n'); const at = Date.now() / 1000 + ++said / 1000; utimesSync(f, at, at); return f; };
const hotFile = () => say(join(mkdtempSync(join(tmpdir(), 'burst-heat-')), 'verdict'));
function hotWorld({ cellUp = false } = {}) {
  const w = world();
  const cellsFake = { tick: async d => { if (cellUp && !burstCells(d).length) up(d, 'svc-9'); } };
  const BUILD = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };
  const adapters = { tracker: local({ db: w.db }), agent: { remoteSlots: remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] }), burst: w.burst, cells: cellsFake, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters), file = hotFile();
  // Settings total 3: one remote slot, two local. The hot verdict cuts it to 2.
  const c = createController(w.db, { lanes: [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }], slots: 3, runbooks: { build: BUILD }, code, waits, adapters, heatFile: file, heatRiseMs: 0, heatStopMs: 0, minFreeGb: 0, disk: () => 1e12 });
  w.db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  for (const id of ['T1', 'T2', 'T3', 'T4']) w.db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'priv' });
  return { ...w, c, file };
}

test('on a hot Mac a pick the burst lets in waits for a cell: nothing starts here only to be withdrawn', async () => {
  const { db, c } = hotWorld();
  for (let i = 0; i < 4; i++) await c.tick();
  assert.equal(db.heat()?.total, 2);
  assert.equal(db.runsIn('running').length, 1, 'one run, on the other machine: no new pick starts here');
  assert.deepEqual(db.runsIn('cancelling', 'cancelled').map(r => `${r.ticket} ${r.withdrawn_by}`), [], 'and none withdrawn');
  assert.equal(db.kv(WANT), '3', 'the other three wait for a cell');
});

test('a run on a burst cell keeps its cell on a hot Mac, and the runs here stay at the cap', async () => {
  const { db, c } = hotWorld({ cellUp: true });
  // A ticket of a repository that is not listed is placed the same way, and never displaces the run on the cell.
  db.upsertTicket({ id: 'O1', source: 'local', title: 'O1', job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'other' });
  const placed = () => db.runsIn('running').map(r => db.kv(`${PLACE}${r.id}`) ?? 'local').sort();
  for (let i = 0; i < 6; i++) await c.tick();
  assert.deepEqual(placed(), ['burst:svc-9', 'remote'], 'one run on the other machine, and one on the cell');
  assert.deepEqual(db.runsIn('cancelling', 'cancelled').map(r => `${r.ticket} ${r.withdrawn_by}`), [], 'and none withdrawn');
});

// Live, 2026-12-22: a run on a cell ranked below work that waited here, so the withdraw plan stopped it ("the order changed")
// while its job ran on the cell. A cell is no slot of this machine: neither the order nor the heat cap takes it back.
test('a run on a burst cell is not withdrawn when work of an earlier outcome ranks above it', async () => {
  const { db, c, file } = hotWorld({ cellUp: true });
  db.kv(`${LIMIT}remote`, 0);
  for (const id of ['T1', 'T2', 'T3', 'T4']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'other' });
  db.upsertTicket({ id: 'K', source: 'local', title: 'Outcome K', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  db.upsertTicket({ id: 'K1', source: 'local', title: 'K1', job: 'build', intent: 'open', parent: 'K', outcome: 'K', blockers: [], repo: 'priv' });
  // T1 and T2 failed on a Railway cell, so this machine is their next place; K1 runs on the cell.
  for (const id of ['T1', 'T2']) { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', owner: 'me' })); db.kvJson(`failedat:${id}#1`, [{ at: 'cells', why: 'its job was refused' }]); }
  up(db, 'svc-9');
  assert.ok(db.startRun({ id: 'K1#1', ticket: 'K1', job: 'build', lane: 'side', owner: 'me' })); assert.ok(takeCell(db, 'K1#1'));
  const placed = () => db.runsIn('running').map(r => `${r.ticket} ${db.kv(`${PLACE}${r.id}`) ?? 'local'}`).sort();
  writeFileSync(file, 'cool\n'); // cool first: both local slots are in use (the hot verdict cuts this machine's own slots, 2 to 1)
  for (let i = 0; i < 5; i++) await c.tick();
  assert.deepEqual(placed(), ['K1 burst:svc-9', 'T1 local', 'T2 local']);
  assert.deepEqual(db.runsIn('cancelling', 'cancelled').map(r => `${r.ticket} ${r.withdrawn_by}`), [], 'none withdrawn');
  // The Mac gets hotter: the cap drops to 1, and a run here stops for it, never the run on the cell.
  say(file);
  await c.tick();
  assert.equal(db.heat()?.slots.local.total, 1);
  assert.deepEqual(placed(), ['K1 burst:svc-9', 'T1 local']);
  assert.deepEqual(db.runsIn('cancelling', 'cancelled').map(r => `${r.ticket} ${r.withdrawn_by}`), ['T2 heat']);
});
