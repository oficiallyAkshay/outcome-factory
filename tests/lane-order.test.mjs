import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { board } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

// The live shape: work streams by label (no key), each with rank, min and jobs, and one catch-all lane.
const LIVE = { slots: 6, lanes: [
  { id: 'Engine', slots: 2, rank: 3, min: 1, jobs: ['build'], description: 'the engine' },
  { id: 'App', slots: 2, rank: 2, mode: 'off' },
  { id: 'Site', slots: 1, rank: 1, abilities: ['pages'] },
  { id: 'rest', catchAll: true, slots: 1 },
] };

async function start(file) {
  const cfg = loadConfig(file);
  const srv = createApi(open(), { lanes: cfg.lanes, laneOrder: cfg.laneOrder, slots: cfg.machineSlots, pools: cfg.pools, configFile: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const put = (base, ids) => fetch(`${base}/api/lanes/order`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ids === undefined ? {} : { ids }) });
const ids = async (base, path = '/api/lanes', pick = b => b.lanes) => pick(await (await fetch(`${base}${path}`)).json()).map(l => l.id);

function config() {
  const file = join(mkdtempSync(join(tmpdir(), 'of-order-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(LIVE));
  return file;
}

test('PUT /api/lanes/order saves the order of lanes by label and keeps every lane field', async () => {
  const file = config();
  const { srv, base } = await start(file);
  try {
    const r = await put(base, ['Site', 'rest', 'Engine', 'App']);
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).lanes.map(l => l.id), ['Site', 'rest', 'Engine', 'App']);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.lanes, LIVE.lanes);
    assert.equal(saved.slots, 6);
    assert.deepEqual(saved.laneOrder, ['Site', 'rest', 'Engine', 'App']);
    assert.deepEqual(await ids(base), ['Site', 'rest', 'Engine', 'App']);
    assert.deepEqual(await ids(base, '/api/filing', b => b.streams), ['Site', 'Engine', 'App']);
    assert.deepEqual(await ids(base, '/api/stats', b => b.lanes), ['Site', 'rest', 'Engine', 'App']);
  } finally { srv.close(); }
});

test('a saved work stream order stays after an engine restart', async () => {
  const file = config();
  const first = await start(file);
  try { assert.equal((await put(first.base, ['App', 'Site', 'Engine', 'rest'])).status, 200); } finally { first.srv.close(); }
  const again = await start(file);
  try { assert.deepEqual(await ids(again.base), ['App', 'Site', 'Engine', 'rest']); } finally { again.srv.close(); }
});

test('a lane the saved order does not name comes after the named ones, in config order', async () => {
  const file = config();
  writeFileSync(file, JSON.stringify({ ...LIVE, lanes: [...LIVE.lanes, { id: 'Docs', slots: 1 }, { id: 'Ops', slots: 1 }], laneOrder: ['Site', 'App', 'Engine', 'rest'] }));
  const { srv, base } = await start(file);
  try {
    assert.deepEqual(await ids(base), ['Site', 'App', 'Engine', 'rest', 'Docs', 'Ops']);
    // A config reload brings a changed order without a restart.
    srv.configure({ ...loadConfig(file), laneOrder: ['Ops', 'Docs'] });
    assert.deepEqual(await ids(base), ['Ops', 'Docs', 'Engine', 'App', 'Site', 'rest']);
  } finally { srv.close(); }
});

test('PUT /api/lanes/order refuses an unknown, missing or repeated id with the reason, and writes nothing', async () => {
  const file = config();
  const { srv, base } = await start(file);
  try {
    for (const [body, why] of [
      [['Site', 'rest', 'Engine', 'App', 'Ghost'], /no lane Ghost/],
      [['Site', 'rest', 'Engine'], /lane App is missing/],
      [['Site', 'Site', 'rest', 'Engine', 'App'], /lane Site is named twice/],
      [undefined, /\$\.ids: missing/],
      [['Site', 3], /\$\.ids\[1\]: expected string/],
    ]) {
      const r = await put(base, body);
      assert.equal(r.status, 400, JSON.stringify(body));
      const err = await r.json();
      assert.match(err.error, why);
      if (Array.isArray(body) && body.every(x => typeof x === 'string')) {
        assert.equal(err.code, 'lane_order_refused');
        assert.deepEqual(err.details.order, ['Engine', 'App', 'Site', 'rest'], 'the refusal carries the stored order for the window to show');
        assert.ok(err.details.problems.length);
      }
    }
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).laneOrder, undefined);
    assert.deepEqual(await ids(base), ['Engine', 'App', 'Site', 'rest']);
  } finally { srv.close(); }
});

test('the saved order changes no lane a ticket goes to and no slot count', async () => {
  const file = config();
  const before = loadConfig(file);
  const { srv, base } = await start(file);
  try { assert.equal((await put(base, ['rest', 'Site', 'App', 'Engine'])).status, 200); } finally { srv.close(); }
  const after = loadConfig(file);
  assert.deepEqual(after.lanes.map(l => l.id), before.lanes.map(l => l.id));
  assert.deepEqual([after.slots, after.machineSlots], [before.slots, before.machineSlots]);
  const route = cfg => board(open(), layoutOf(cfg.lanes, cfg.machineSlots, cfg.pools)).route({ id: 'X-1', labels: ['stream:Site'] });
  assert.equal(route(after), route(before));
});

test('PUT /api/lanes/order answers 409 with no config file', async () => {
  const srv = createApi(open(), { lanes: LIVE.lanes }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try { assert.equal((await put(`http://127.0.0.1:${srv.address().port}`, ['Engine'])).status, 409); } finally { srv.close(); }
});
