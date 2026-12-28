import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { plan, startOrder } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { loadConfig, setLaneSlots, saveLaneOrder } from '../src/config.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';

// The saved list order of the work streams (laneOrder) is the order they start work in.
const clock = (start = 1000) => { let t = start; return () => ++t; };
const fresh = () => open(':memory:', { now: clock() });
const goal = (db, id, stream, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', labels: [`stream:${stream}`], ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', parent, outcome: parent, ...o });
// One outcome with one build in each named stream, filed in that order: with no rank, the first one filed goes first.
const work = (db, ...streams) => streams.forEach(s => { goal(db, `${s}-1`, s); kid(db, `${s}-2`, `${s}-1`); });
const ids = picks => picks.map(p => p.ticket.id);
const sorted = (db, L, list) => list.map(id => db.ticket(id)).sort(startOrder(db, L)).map(t => t.id);
const lane = (id, o = {}) => ({ id, slots: 1, ...o });

test('the saved order decides which stream starts first, and rank is not read', () => {
  const db = fresh();
  work(db, 'a', 'b', 'c');
  const lanes = [lane('a', { rank: 9 }), lane('b'), lane('c')];
  const L = layoutOf(lanes, 1, [], ['c', 'b', 'a']);
  assert.deepEqual(ids(plan(db, L)), ['c-2']);
  assert.deepEqual(sorted(db, L, ['a-2', 'b-2', 'c-2']), ['c-2', 'b-2', 'a-2'], 'the forecast sorts by the same rule');
  // With no saved order, rank decides as before.
  assert.deepEqual(ids(plan(db, layoutOf(lanes, 1, []))), ['a-2']);
  assert.deepEqual(ids(plan(db, layoutOf(lanes, 1, [], []))), ['a-2']);
});

test('a stream the saved order does not name goes after every named one, whatever its rank', () => {
  const db = fresh();
  work(db, 'a', 'b', 'c');
  const L = layoutOf([lane('a', { rank: 9 }), lane('b'), lane('c')], 3, [], ['c', 'b']);
  assert.deepEqual(ids(plan(db, L)), ['c-2', 'b-2', 'a-2']);
});

test('urgent work stays first, and a blocker takes the place of the work it holds up', () => {
  const db = fresh();
  work(db, 'a', 'b', 'c');
  const L = layoutOf([lane('a'), lane('b'), lane('c')], 1, [], ['c', 'a', 'b']);
  db.upsertTicket({ id: 'c-2', source: 'test', blockers: ['b-2'] });
  assert.deepEqual(ids(plan(db, L)), ['b-2'], 'b holds up the top stream: it goes before a');
  db.upsertTicket({ id: 'c-2', source: 'test', blockers: [] });
  assert.deepEqual(ids(plan(db, L)), ['c-2']);
  goal(db, 'b-3', 'b'); kid(db, 'b-4', 'b-3', { priority: 1 });
  assert.deepEqual(ids(plan(db, L)), ['b-4'], 'urgent goes before every stream');
});

test('a high stream fills its own slots, and a lower stream with a min still gets it', () => {
  const db = fresh();
  for (const s of ['low', 'high']) { goal(db, `${s}-1`, s); for (const n of [2, 3, 4]) kid(db, `${s}-${n}`, `${s}-1`); }
  const L = layoutOf([lane('low', { slots: 2, min: 1 }), lane('high', { slots: 3 })], 3, [], ['high', 'low']);
  assert.deepEqual(ids(plan(db, L)).sort(), ['high-2', 'high-3', 'low-2']);
});

test('a review goes before a new build of its own stream, in the saved order of the streams', () => {
  const db = fresh();
  work(db, 'a');
  goal(db, 'b-1', 'b'); kid(db, 'b-2', 'b-1');
  goal(db, 'r-1', 'b');
  assert.deepEqual(ids(plan(db, layoutOf([lane('a'), lane('b')], 1, [], ['b', 'a']))), ['r-1']);
});

test('a ticket of a pool takes the place of its outcome\'s stream', () => {
  const db = fresh();
  goal(db, 'a-1', 'a'); goal(db, 'b-1', 'b'); work(db, 'c');
  const pools = [{ id: 'checks', jobs: ['review'], slots: 2 }];
  const L = layoutOf([lane('a'), lane('b'), lane('c')], 4, pools, ['b', 'c', 'a']);
  assert.deepEqual(sorted(db, L, ['a-1', 'c-2', 'b-1']), ['b-1', 'c-2', 'a-1']);
});

const LIVE = { slots: 1, lanes: [lane('a'), lane('b')] };
const config = (extra = {}) => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-starts-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ ...LIVE, ...extra }));
  return file;
};

test('a new order reaches a running engine with no restart, and stops or moves no running build', async () => {
  const file = config({ laneOrder: ['a', 'b'] });
  const db = fresh();
  work(db, 'a', 'b');
  goal(db, 'a-3', 'a'); kid(db, 'a-4', 'a-3');
  const releases = [];
  const code = { ok: () => new Promise(done => releases.push(() => done({ ok: true }))) };
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
  const cfg = loadConfig(file);
  const ctl = createController(db, { lanes: cfg.lanes, slots: cfg.slots, runbooks, code });
  const until = async n => { for (let i = 0; i < 500 && releases.length < n; i++) await new Promise(r => setTimeout(r, 10)); assert.equal(releases.length, n); };
  assert.equal(await ctl.tick(), 1);
  await until(1);
  saveLaneOrder(file, { ids: ['b', 'a'] });
  ctl.configure(loadConfig(file));
  ctl.configure({ runbooks });
  await ctl.tick();
  assert.deepEqual(db.runs().map(r => [r.ticket, r.state, r.lane]), [['a-2', 'running', 'a']]);
  releases[0]();
  await ctl.settle();
  await ctl.tick();
  assert.deepEqual(db.runs().filter(r => r.state === 'running').map(r => r.ticket), ['b-2'], 'the next free slot goes by the new order');
  await until(2);
  releases[1]();
  await ctl.settle();
});

test('a change of the slot count keeps the saved order', () => {
  const file = config({ laneOrder: ['b', 'a'] });
  const L = setLaneSlots(file, 'a', 2);
  const db = fresh();
  work(db, 'a', 'b');
  assert.deepEqual(ids(plan(db, L)), ['b-2']);
});

test('the Home forecast reads a new order at once', async () => {
  const file = config();
  const db = fresh();
  work(db, 'a', 'b');
  const cfg = loadConfig(file);
  const srv = createApi(db, { lanes: cfg.lanes, laneOrder: cfg.laneOrder, slots: cfg.machineSlots, pools: cfg.pools, configFile: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const starts = async () => Object.fromEntries((await (await fetch(`${base}/api/throughput`)).json()).streams.map(s => [s.id, s.run[0][0]]));
  try {
    const before = await starts();
    assert.ok(before.a < before.b);
    assert.equal((await fetch(`${base}/api/lanes/order`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['b', 'a'] }) })).status, 200);
    const after = await starts();
    assert.ok(after.b < after.a, JSON.stringify(after));
  } finally { srv.close(); }
});
