// The stop rules of the burst cells (adapters/agent/railway.mjs), checked on each tick: idle cells, endsAt, the cost cap, a cell
// Railway does not confirm gone (asked again after a growing wait), and a cell that dies with a run. Cells are on demand, and never more than maxCells at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells, takeCell, placeRun, farLost } from '../src/place.mjs';
import { cellJob } from '../adapters/agent/cells.mjs';
import { openBurst, burstTick, burstDone, burstStopped, startBurst, WANT, LIMIT, JOB, COST } from '../src/burst.mjs';
import { remoteOf, PLACE, DOWN } from '../adapters/agent/remote.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const MIN = 60_000;
const provider = s => railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN });
// Starts `n` cells and ticks once more so they read up.
async function started(w, p, n) {
  w.db.kv(WANT, n);
  await p.tick(w.db, w.burst);
  w.tick(30_000);
  await p.tick(w.db, w.burst);
  w.db.kv(WANT, 0);
}
function busy(db, id, ticket) {
  db.upsertTicket({ id: ticket, source: 'test', job: 'build', repo: 'priv' });
  assert.ok(db.startRun({ id, ticket, job: 'build', lane: 'x', owner: 'me' }));
  assert.ok(takeCell(db, id));
}

test('an idle cell stops after idleMinutes; all stop at endsAt', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 20, endsAt: '2026-12-22T14:00:00Z' }), p = provider(s);
    await started(w, p, 2);
    busy(w.db, 'B1#1', 'B1');
    w.tick(19 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(burstCells(w.db).length, 2, 'not yet idle 20 minutes');
    w.tick(2 * MIN);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db).map(c => c.run), ['B1#1'], 'the idle cell stopped; the busy one stays');
    assert.equal(s.services.size, 1, 'and Railway removed it');
    // On demand: work waits again in the same burst, and a cell starts again.
    w.db.kv(WANT, 1);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStart'), 3);
    // endsAt: every cell stops, the busy one too, and the burst closes.
    w.tick(2 * 60 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 0);
    assert.deepEqual(burstCells(w.db), []);
    assert.equal(openBurst(w.db), null);
    // With nothing running or waiting, no instance stays up and none starts.
    w.db.kv(WANT, 3);
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 0);
  } finally { await s.close(); }
});

test('the burst stops when the cost passes maxDollarsPerHour', async () => {
  const s = await standIn();
  try {
    // 4 cells at $0.50 a cell-hour: $2.00 an hour, so the $1.00 cap passes after 30 minutes.
    const w = world({ dollarsPerCellHour: 0.5, maxDollarsPerHour: 1, idleMinutes: 600 }), p = provider(s);
    await started(w, p, 4);
    w.tick(25 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 4, '$0.83 so far: the burst goes on');
    w.tick(10 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 0, 'past $1.00: every cell stops');
    assert.equal(openBurst(w.db), null, 'and the burst closes');
    // The burst stays stopped, with one alarm, until the owner starts it again.
    w.db.kv(WANT, 2);
    w.tick(2 * 60 * MIN);
    assert.equal(burstTick(w.db, w.burst), null);
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 0, 'no cell starts in a stopped burst');
    assert.equal(burstStopped(w.db), 'cost');
    assert.match(w.db.alarms().find(a => a.key === COST).text, /outcome-factory burst start/);
    assert.equal(startBurst(w.db), true);
    assert.equal(w.db.alarms().some(a => a.key === COST), false);
    assert.equal(burstTick(w.db, w.burst).state, 'starting');
    await p.tick(w.db, w.burst);
    assert.equal(s.services.size, 2, 'started again: the tickets that wait get their cells');
  } finally { await s.close(); }
});

test('the cost cap is dollars in one hour: a burst under it each hour goes on, whatever it cost in all', async () => {
  const s = await standIn();
  try {
    // 2 cells at $0.40 a cell-hour: $0.80 an hour, under the $1.00 cap in every hour, and $2.40 after three hours.
    const w = world({ dollarsPerCellHour: 0.4, maxDollarsPerHour: 1, idleMinutes: 600 }), p = provider(s);
    await started(w, p, 2);
    for (let i = 0; i < 18; i++) { w.tick(10 * MIN); await p.tick(w.db, w.burst); }
    assert.equal(s.services.size, 2, 'three hours on, both cells still run');
    assert.ok(openBurst(w.db), 'and the burst is open');
  } finally { await s.close(); }
});

test('a cell Railway does not confirm gone raises one alarm', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s);
    await started(w, p, 1);
    s.keep = true; // Railway answers the delete, but the instance stays
    w.tick(6 * MIN);
    await p.tick(w.db, w.burst);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStop'), 1, 'not asked again on the next tick: it waits 1 minute first');
    for (let i = 0; i < 4; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.equal(s.ops('cellStop'), 3, 'asked again after 1, then 2 minutes: the wait grows');
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0, 'three reads in 6 minutes are lag: no alarm yet');
    for (let i = 0; i < 3; i++) { w.tick(6 * MIN); await p.tick(w.db, w.burst); }
    const alarms = w.db.alarms().filter(a => a.key.startsWith('burst:leak:'));
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0].count, 1, 'one alarm, not one a tick');
    assert.match(alarms[0].text, /did not confirm that the burst cell svc-1 is gone/);
    // A leaked cell counts against maxCells and is never a slot.
    assert.equal(burstCells(w.db)[0].state, 'leaked');
    s.keep = false;
    w.tick(61 * MIN);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db), []);
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0, 'gone at last: the alarm clears');
    const row = w.db.alarmRows().find(r => r.key.startsWith('burst:leak:'));
    assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), [], 'a leak that healed itself is no recovery: the repeat rule never files a ticket for Railway lag');
  } finally { await s.close(); }
});

test('a cell still listed on the first read after its stop raises no leak alarm', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s);
    await started(w, p, 1);
    s.keep = true; // Railway is slow to drop the instance
    w.tick(6 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(burstCells(w.db)[0].state, 'leaked', 'not confirmed gone yet');
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0, 'one read that still shows it is lag, not a leak');
    s.keep = false;
    w.tick(2 * MIN);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db), []);
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0);
  } finally { await s.close(); }
});

test('a stop whose list read fails raises no leak alarm and asks again', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s);
    await started(w, p, 1);
    s.listFails = true; // Railway is unreachable for the list: nothing shows the cell is still there
    w.tick(6 * MIN);
    await p.tick(w.db, w.burst);
    assert.equal(w.db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0, 'an unread list is no leak');
    assert.equal(burstCells(w.db)[0].state, 'leaked', 'the cell still counts against maxCells until confirmed gone');
    s.listFails = false;
    w.tick(2 * MIN);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db), [], 'confirmed gone on the next read');
  } finally { await s.close(); }
});

test('a cell that dies with a run puts the run back in the queue', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s), remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] });
    await started(w, p, 2);
    busy(w.db, 'B1#1', 'B1');
    const dead = w.db.kv(`${PLACE}B1#1`).slice('burst:'.length);
    s.services.get(dead).status = 'CRASHED';
    w.tick(MIN); // an up cell's health is read once a minute
    await p.tick(w.db, w.burst);
    assert.equal(w.db.kv(`${PLACE}B1#1`), null, 'the run lost its place');
    assert.ok(!burstCells(w.db).some(c => c.id === dead), 'the dead cell is removed and never used again');
    // The step's fault, whatever it is, becomes the remote requeue the controller places again.
    const back = farLost(w.db, 'B1#1', new Error('the job runner lost its host'), 300);
    assert.equal(back.remote, true);
    assert.equal(back.kind, 'transient');
    assert.match(back.message, new RegExp(`burst cell ${dead} went down while it held the run`));
    // Placed again: the production slot first, then the other cell; the dead one is gone.
    w.db.upsertTicket({ id: 'R1', source: 'test', job: 'build', repo: 'priv' });
    w.db.startRun({ id: 'R1#1', ticket: 'R1', job: 'build', lane: 'x', owner: 'me' });
    w.db.kv(`${PLACE}R1#1`, 'remote');
    assert.equal(placeRun(w.db, w.db.ticket('B1'), { remote, total: 2 }), 'burst');
    assert.ok(takeCell(w.db, 'B1#1'));
    assert.notEqual(w.db.kv(`${PLACE}B1#1`), `burst:${dead}`);
    // A step fault on a cell that is still up is the step's own: no requeue.
    assert.equal(farLost(w.db, 'B1#1', new Error('the model call failed'), 300), null);
    // A cell that did not take the job: the run goes back too, the cell is not used again, and the production host stays open.
    const cell = w.db.kv(`${PLACE}B1#1`).slice('burst:'.length);
    const refused = farLost(w.db, 'B1#1', Object.assign(new Error('the other machine took no job'), { remoteDown: true }), 300);
    assert.equal(refused.remote, true);
    assert.equal(burstCells(w.db).find(c => c.id === cell).state, 'dead');
    assert.equal(w.db.kv(DOWN), null);
    await p.tick(w.db, w.burst);
    assert.ok(!burstCells(w.db).some(c => c.id === cell), 'and it is removed on the next tick');
  } finally { await s.close(); }
});

test('a cell whose run ended while its job still ran there takes no new run, and stops on the next tick', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s);
    await started(w, p, 2);
    busy(w.db, 'B1#1', 'B1');
    const held = w.db.kv(`${PLACE}B1#1`).slice('burst:'.length);
    cellJob(w.db, 'B1#1', true);
    // The run is cancelled and its job process killed: the call never ends here, and the job runs on there.
    w.db.moveRun('B1#1', ['running'], 'cancelled');
    busy(w.db, 'B2#1', 'B2');
    assert.notEqual(w.db.kv(`${PLACE}B2#1`), `burst:${held}`, 'the next run takes the other cell');
    w.db.upsertTicket({ id: 'B3', source: 'test', job: 'build', repo: 'priv' });
    assert.ok(w.db.startRun({ id: 'B3#1', ticket: 'B3', job: 'build', lane: 'x', owner: 'me' }));
    assert.equal(takeCell(w.db, 'B3#1'), false, 'the busy cell is no free cell');
    await p.tick(w.db, w.burst);
    assert.ok(!burstCells(w.db).some(c => c.id === held), 'it stopped');
    assert.ok(!s.services.has(held), 'and Railway removed it, which ends its job');
    assert.equal(w.db.kv(`${JOB}${held}`), null);
    // A job that ended there leaves its cell free.
    cellJob(w.db, 'B2#1', true);
    cellJob(w.db, 'B2#1', false);
    await p.tick(w.db, w.burst);
    assert.ok(burstCells(w.db).some(c => c.state === 'up' && c.run === 'B2#1'));
    // A job that ended after its run lost its place there (the run stays here now) closes its mark too: the cell is free, not stopped.
    const cell = w.db.kv(`${PLACE}B2#1`).slice('burst:'.length);
    cellJob(w.db, 'B2#1', true);
    w.db.kvDelete(`${PLACE}B2#1`);
    cellJob(w.db, 'B2#1', false);
    assert.equal(w.db.kv(`${JOB}${cell}`), null);
    await p.tick(w.db, w.burst);
    assert.ok(burstCells(w.db).some(c => c.id === cell && c.state === 'up'), 'the cell is kept');
  } finally { await s.close(); }
});

test('the burst never asks for more than maxCells instances at once', async () => {
  const s = await standIn();
  try {
    const w = world({ cells: 3, maxCells: 4 }), p = provider(s);
    w.db.kv(`${LIMIT}burst`, 9); // a limit above maxCells
    w.db.kv(WANT, 10);
    await p.tick(w.db, w.burst);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStart'), 4);
    // A cell not confirmed gone still counts: no fifth starts in its place.
    s.keep = true;
    w.db.kv(`${LIMIT}burst`, 3);
    w.tick(30_000);
    await p.tick(w.db, w.burst);
    w.db.kv(`${LIMIT}burst`, 4);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStart'), 4);
    assert.equal(s.services.size, 4);
  } finally { await s.close(); }
});

test('with no finished run a waiting ticket starts a cell, and an idle cell that stops does not stop the next one', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 20 }), p = provider(s), first = openBurst(w.db).id;
    assert.equal(w.db.runsEndedAfter(0, 0, 10).length, 0, 'no run has ended');
    await started(w, p, 1);
    assert.equal(s.ops('cellStart'), 1, 'the ticket that waits started a cell');
    assert.equal(openBurst(w.db).state, 'open', 'a cell started: the row is no longer starting');
    w.tick(21 * MIN);
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db), [], 'the idle cell stopped');
    assert.equal(burstTick(w.db, w.burst)?.id, first, 'and the burst stays open');
    // Hours later, with no run ended in between, the next ticket that waits starts the next cell.
    w.tick(5 * 60 * MIN);
    burstTick(w.db, w.burst);
    await started(w, p, 1);
    assert.equal(s.ops('cellStart'), 2);
    assert.deepEqual(burstCells(w.db).map(c => c.state), ['up']);
    assert.equal(openBurst(w.db).id, first);
  } finally { await s.close(); }
});

test('a cell that did not take its job and was the last one leaves the burst open for the next cell', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s), first = openBurst(w.db).id;
    await started(w, p, 1);
    busy(w.db, 'B1#1', 'B1');
    assert.ok(farLost(w.db, 'B1#1', Object.assign(new Error('the cell took no job'), { remoteDown: true }), 300));
    await p.tick(w.db, w.burst);
    assert.deepEqual(burstCells(w.db), []);
    assert.equal(openBurst(w.db).id, first);
    w.db.kv(WANT, 1);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStart'), 2, 'the run that went back to the queue gets a new cell');
  } finally { await s.close(); }
});

test('a run that ends done on a burst cell is counted for status', async () => {
  const s = await standIn();
  try {
    const w = world(), p = provider(s);
    await started(w, p, 1);
    busy(w.db, 'B1#1', 'B1');
    w.tick(1000);
    w.db.moveRun('B1#1', ['running'], 'done');
    w.tick(1000);
    burstTick(w.db, w.burst);
    assert.deepEqual(burstDone(w.db), { count: 1, last: ['B1#1'] });
  } finally { await s.close(); }
});

test('a cell Railway lists for under 15 minutes after its stop raises neither the leak alarm nor the starved alarm', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s, w.now);
    await started(w, p, 1);
    s.keep = true;
    w.tick(6 * MIN);
    await p.tick(w.db, w.burst);
    w.db.kv(WANT, 1);
    for (let i = 0; i < 8; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.equal(burstCells(w.db)[0].state, 'leaked');
    assert.deepEqual(w.db.alarms().filter(a => a.key.startsWith('burst:')).map(a => a.key), [], 'lag clears itself: no alarm to recover');
    for (let i = 0; i < 12; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.ok(w.db.alarms().some(a => a.key.startsWith('burst:leak:')), 'still listed after 15 minutes: a leak');
  } finally { await s.close(); }
});

test('a cell marked dead by the job path has its grace counted from its first stop, not from the epoch', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s, w.now);
    await started(w, p, 1);
    s.keep = true;
    const c = burstCells(w.db)[0];
    w.db.kv(`burst:cell:${c.id}`, JSON.stringify({ ...c, state: 'dead', run: null, why: 'it did not take the job' })); // as adapters/agent/cells.mjs writes it: no stopAt
    w.db.kv(WANT, 1);
    for (let i = 0; i < 10; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.deepEqual(w.db.alarms().filter(a => a.key.startsWith('burst:')).map(a => a.key), [], 'lag after a dead mark raises no alarm within 15 minutes');
    for (let i = 0; i < 12; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.ok(w.db.alarms().some(a => a.key.startsWith('burst:leak:')), 'still listed after 15 minutes: a leak');
  } finally { await s.close(); }
});

test('a cell whose stop was held back for an hour gets its 15 minutes of lag counted from the stop Railway answered', async () => {
  const s = await standIn();
  try {
    const w = world({ idleMinutes: 5 }), p = provider(s, w.now);
    await started(w, p, 1);
    s.keep = true;
    const c = burstCells(w.db)[0];
    w.db.kv(`burst:cell:${c.id}`, JSON.stringify({ ...c, state: 'stopping', why: 'the burst is closed', tries: 0, nextAt: w.db.now(), stopAt: w.db.now() - 60 * MIN })); // marked an hour ago, its stop held back since
    w.db.kv(WANT, 1);
    for (let i = 0; i < 10; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.deepEqual(w.db.alarms().filter(a => a.key.startsWith('burst:')).map(a => a.key), [], 'lag after the first answered stop raises no alarm within 15 minutes');
    for (let i = 0; i < 12; i++) { w.tick(MIN); await p.tick(w.db, w.burst); }
    assert.ok(w.db.alarms().some(a => a.key.startsWith('burst:leak:')), 'still listed 15 minutes after that stop: a leak');
  } finally { await s.close(); }
});
