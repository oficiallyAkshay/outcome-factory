// The other machine also runs other work: on a busy day it read load 20 to 26 on 10 cores with 26% of its memory free while every
// remote cell was full. With adapters.agent.remoteSlots.guard, its last meter (meters.remote) past the limits keeps new runs off it
// (src/place.mjs remoteHold); a run already there goes on, and no meter or an old one holds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { createMeters } from '../src/meters.mjs';
import { placeRun, cellView, remoteHold } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { check } from '../src/schema.mjs';

const guard = { loadPerCore: 1.5, freeRatio: 0.1 };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'], guard }), total = 3; // 2 remote cells, 1 local cell
const meter = (perCore, free = 0.5, asOf = 1000) => ({ host: { cores: 10 }, load: { one: perCore * 10 }, memory: { total: 16, free: 16 * free }, asOf, everySec: 15 });
const T = id => ({ id, source: 'test', title: id, job: 'build', intent: 'open', repo: 'x' });

test('the guard is read from the settings, and only its numbers are kept', () => {
  assert.deepEqual(remote.guard, guard);
  assert.deepEqual(remoteOf({ cmd: ['x'], slots: 1, guard: { loadPerCore: '2', freeRatio: 0.2 } }).guard, { freeRatio: 0.2 });
  assert.deepEqual(remoteOf({ cmd: ['x'], slots: 1 }).guard, guard, 'no guard set: the documented limits');
  assert.equal('guard' in remoteOf({ cmd: ['x'], slots: 1, guard: false }), false, 'false turns it off');
  assert.equal('guard' in remoteOf({ cmd: ['x'], slots: 1, guard: {} }), false, 'an empty object turns it off');
  const cfg = g => ({ adapters: { agent: { remoteSlots: { cmd: ['x'], slots: 1, guard: g } } } });
  assert.deepEqual(check('config', cfg(guard)).filter(e => e.includes('remoteSlots')), [], 'the config takes the guard');
  assert.deepEqual(check('config', cfg(false)).filter(e => e.includes('remoteSlots')), [], 'and takes false');
  assert.ok(check('config', cfg(true)).some(e => e.includes('remoteSlots.guard')), 'but not true');
  assert.ok(check('config', cfg({ load: 2 })).some(e => e.includes('remoteSlots.guard')), 'and refuses a key it does not know');
});

test('the hold: load past the limit or too little free memory holds; under it, no guard, no meter or an old meter holds nothing', () => {
  assert.equal(remoteHold(meter(2.5), guard, 1000), 'load', 'load 2.5 for each core, limit 1.5');
  assert.equal(remoteHold(meter(1.0), guard, 1000), null, 'load 1.0 for each core');
  assert.equal(remoteHold(meter(1.0, 0.05), guard, 1000), 'load', 'free share 0.05, limit 0.1');
  assert.equal(remoteHold(meter(2.5), guard, 1000 + 45_000), 'load', 'three periods old still counts');
  assert.equal(remoteHold(meter(2.5), guard, 1000 + 45_001), null, 'older than three periods: the guard does nothing');
  assert.equal(remoteHold({ ...meter(2.5), everySec: 60 }, guard, 1000 + 120_000), 'load', 'the period is the source\'s own');
  assert.equal(remoteHold(meter(2.5), undefined, 1000), null, 'no guard');
  assert.equal(remoteHold(null, guard, 1000), null, 'no meters.remote source');
  assert.equal(remoteHold({ error: 'the command failed' }, guard, 1000), null, 'a meter that cannot be read');
  assert.equal(remoteHold({ reading: true }, guard, 1000), null, 'a meter not read yet');
  assert.equal(remoteHold(meter(2.5), { freeRatio: 0.1 }, 1000), null, 'a limit not set is no limit');
});

test('placement: over the guard a listed repository\'s run takes a local cell, or waits when local is full; under it, a remote cell', () => {
  const db = open(':memory:', { now: () => 1000 });
  const add = id => { db.upsertTicket(T(id)); return db.ticket(id); };
  assert.equal(placeRun(db, add('A'), { remote, total, held: remoteHold(meter(2.5), guard, 1000) }), 'local');
  assert.equal(placeRun(db, add('A'), { remote, total, held: remoteHold(meter(1.0, 0.05), guard, 1000) }), 'local', 'low memory: no remote placement');
  assert.equal(placeRun(db, add('A'), { remote, total, held: remoteHold(meter(1.0), guard, 1000) }), 'remote');
  add('L');
  assert.ok(db.startRun({ id: 'L#1', ticket: 'L', job: 'build', lane: 'x', owner: 'me' }));
  assert.equal(placeRun(db, add('B'), { remote, total, held: 'load' }), null, 'the local cell is full: the run waits');
  assert.deepEqual(cellView(db, { remote, total, held: 'load' }).remoteHeldFor, 'load');
  assert.equal('remoteHeldFor' in cellView(db, { remote, total }), false);
});

function rig(db, read, far = remote) {
  const blocks = new Map(), logs = [];
  const code = { make: ctx => new Promise(ok => blocks.set(ctx.ticket.id, () => ok({ ok: true }))) };
  const build = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] };
  const ctl = createController(db, { lanes: [{ id: 'x', catchAll: true, slots: total }], slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: far } }, remoteMeter: read, log: l => logs.push(l) });
  return { ctl, blocks, logs };
}
const remoteRuns = db => cellView(db, { remote, total }).remote.filter(Boolean).map(c => c.ticket);

test('the controller: no new remote run while the meter is past the guard, a running remote run is never withdrawn, and new runs go there again under it', async () => {
  let t = 1000, now = meter(1.0);
  const db = open(':memory:', { now: () => ++t });
  const w = rig(db, async () => ({ ...now, asOf: t }));
  db.upsertTicket(T('a1'));
  await w.ctl.tick();
  assert.deepEqual(remoteRuns(db), ['a1'], 'under the limit: the run takes a remote cell');
  now = meter(2.5);
  db.upsertTicket(T('b1'));
  await w.ctl.tick();
  assert.deepEqual(remoteRuns(db), ['a1'], 'the running remote run keeps its place');
  assert.equal(db.run(db.runsOf('a1')[0].id).state, 'running');
  assert.equal(db.kv(`${PLACE}${db.runsOf('b1')[0].id}`), null, 'the new run took the local cell');
  db.upsertTicket(T('c1'));
  await w.ctl.tick();
  assert.equal(db.runsOf('c1').length, 0, 'local is full: the new run waits, and no remote cell is taken');
  assert.ok(w.logs.includes('the other machine is over its guard: no new run goes there'), w.logs.join('\n'));
  now = meter(1.0);
  await w.ctl.tick();
  assert.deepEqual(remoteRuns(db), ['a1', 'c1'], 'under the limit again: the waiting ticket goes there');
  for (const id of ['a1', 'b1', 'c1']) { await new Promise(r => setTimeout(r, 20)); w.blocks.get(id)?.(); }
  await w.ctl.settle();
});

test('the controller: an old meter holds nothing', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const w = rig(db, async () => meter(2.5, 0.5, t - 60_000));
  db.upsertTicket(T('a1'));
  await w.ctl.tick();
  assert.deepEqual(remoteRuns(db), ['a1']);
  await new Promise(r => setTimeout(r, 20)); w.blocks.get('a1')?.();
  await w.ctl.settle();
});

test('meters.remote gives the other machine\'s meter with its period, and null with no source', async () => {
  const run = async cmd => (cmd === 'far' ? '{"cores":10,"load":25,"memory":{"total":16,"free":4}}' : '');
  const m = createMeters({ config: { remote: { command: ['far'], everySec: 30 } }, run, now: () => 5000, sleep: async () => {}, platform: { freeBytes: async () => 1 } });
  assert.deepEqual(await m.remote(), { host: { cores: 10 }, cpu: null, load: { one: 25 }, memory: { total: 16, free: 4 }, asOf: 5000, everySec: 30 });
  assert.equal(await createMeters({ run, platform: { freeBytes: async () => 1 } }).remote(), null);
});

test('GET /api/cells says remoteHeldFor "load" while the guard holds, and nothing under it', async () => {
  let read = meter(2.5);
  const db = open(':memory:', { now: () => 1000 });
  const machine = { configure() {}, read: async () => ({}), remote: async () => read };
  const srv = createApi(db, { token: 'test-token', machine, agent: { remoteSlots: remote } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const get = async () => (await fetch(`http://127.0.0.1:${srv.address().port}/api/cells`, { headers: { authorization: 'Bearer test-token' } })).json();
  try {
    assert.equal((await get()).remoteHeldFor, 'load');
    read = meter(1.0);
    assert.equal('remoteHeldFor' in await get(), false);
  } finally { srv.close(); }
});

// The live config had meters.remote and no remoteSlots.guard, so a busy other machine still took new runs: the guard is on by default.
const unset = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), off = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'], guard: false });
const cellsWith = async (far, read) => {
  const db = open(':memory:', { now: () => 1000 });
  const machine = { configure() {}, read: async () => ({}), remote: async () => read };
  const srv = createApi(db, { token: 'test-token', machine, agent: { remoteSlots: far } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try { return await (await fetch(`http://127.0.0.1:${srv.address().port}/api/cells`, { headers: { authorization: 'Bearer test-token' } })).json(); } finally { srv.close(); }
};

test('with no guard set, a meter of 2.0 load for each core holds the other machine: GET /api/cells and placement', async () => {
  assert.equal((await cellsWith(unset, meter(2.0))).remoteHeldFor, 'load');
  assert.equal('remoteHeldFor' in await cellsWith(unset, meter(1.0)), false, 'under the limit: nothing held');
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const w = rig(db, async () => ({ ...meter(2.0), asOf: t }), unset);
  db.upsertTicket(T('a1'));
  await w.ctl.tick();
  assert.equal(db.runsOf('a1').length, 1);
  assert.equal(db.kv(`${PLACE}${db.runsOf('a1')[0].id}`), null, 'the new run took the local cell, not a remote one');
  assert.deepEqual(remoteRuns(db), []);
  await new Promise(r => setTimeout(r, 20)); w.blocks.get('a1')?.();
  await w.ctl.settle();
});

test('guard: false turns the hold off', async () => {
  assert.equal('remoteHeldFor' in await cellsWith(off, meter(2.0)), false);
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  const w = rig(db, async () => ({ ...meter(2.0), asOf: t }), off);
  db.upsertTicket(T('a1'));
  await w.ctl.tick();
  assert.deepEqual(remoteRuns(db), ['a1'], 'past the documented limits, the run still takes a remote cell');
  await new Promise(r => setTimeout(r, 20)); w.blocks.get('a1')?.();
  await w.ctl.settle();
});
