// A work stream has a name people read, set by POST /api/lanes/:id { name }; its id never changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';

const LIVE = { slots: 6, lanes: [
  { id: 'app-public', slots: 2, mode: 'off', rank: 2, jobs: ['build'] },
  { id: 'Site', slots: 1 },
  { id: 'rest', catchAll: true, slots: 1 },
], laneOrder: ['Site', 'rest', 'app-public'] };

async function start(file) {
  const cfg = loadConfig(file);
  const srv = createApi(open(), { lanes: cfg.lanes, laneOrder: cfg.laneOrder, slots: cfg.machineSlots, pools: cfg.pools, configFile: file }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const file = () => { const f = join(mkdtempSync(join(tmpdir(), 'of-name-')), 'outcome-factory.json'); writeFileSync(f, JSON.stringify(LIVE)); return f; };
const post = (base, id, body) => fetch(`${base}/api/lanes/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const names = async (base, path = '/api/lanes', pick = b => b.lanes) => Object.fromEntries(pick(await (await fetch(`${base}${path}`)).json()).map(l => [l.id, l.name]));

test('a rename is saved, listed by every read, kept by a restart, and leaves the rest of the stream alone', async () => {
  const f = file(), a = await start(f);
  try {
    assert.equal((await names(a.base))['app-public'], 'App Public');
    const r = await post(a.base, 'app-public', { name: '  The public app ' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).lanes.find(l => l.id === 'app-public').name, 'The public app');
    for (const [p, pick] of [['/api/lanes', b => b.lanes], ['/api/filing', b => b.streams], ['/api/stats', b => b.lanes], ['/api/throughput', b => b.streams]]) {
      const got = await names(a.base, p, pick);
      assert.equal(got['app-public'], 'The public app', p);
    }
    const saved = JSON.parse(readFileSync(f, 'utf8')), lane = saved.lanes[0];
    assert.deepEqual({ ...lane, name: undefined }, { ...LIVE.lanes[0], name: undefined });
    assert.equal(lane.name, 'The public app');
    assert.deepEqual(saved.laneOrder, LIVE.laneOrder);
    assert.equal(saved.slots, 6);
    const view = await (await fetch(`${a.base}/api/lanes`)).json();
    assert.deepEqual(view.lanes.map(l => l.id), ['Site', 'rest', 'app-public']);
    const l = view.lanes.find(x => x.id === 'app-public');
    assert.equal(l.mode, 'off'); assert.equal(l.slots, 2);
  } finally { a.srv.close(); }
  const b = await start(f);
  try { assert.equal((await names(b.base))['app-public'], 'The public app'); } finally { b.srv.close(); }
});

test('the catch-all stream can be renamed, and an empty name brings the first name back', async () => {
  const f = file(), a = await start(f);
  try {
    assert.equal((await post(a.base, 'rest', { name: 'Everything else' })).status, 200);
    assert.equal((await names(a.base)).rest, 'Everything else');
    assert.equal((await post(a.base, 'rest', { name: '   ' })).status, 200);
    assert.equal((await names(a.base)).rest, 'Rest');
    assert.equal('name' in JSON.parse(readFileSync(f, 'utf8')).lanes[2], false);
  } finally { a.srv.close(); }
});

test('a name that is too long, has a line break or is in use is refused with its reason and writes nothing', async () => {
  const f = file(), a = await start(f), before = readFileSync(f, 'utf8');
  try {
    for (const [name, reason] of [['x'.repeat(41), /\$\.name: longer than 40/], ['two\nlines', /line break/], ['site', /already reads as "Site"/], ['APP PUBLIC', /already reads as "App Public"/]]) {
      const r = await post(a.base, name === 'APP PUBLIC' ? 'Site' : 'app-public', { name });
      assert.equal(r.status, 400, name);
      assert.match((await r.json()).error ?? '', reason);
      assert.equal(readFileSync(f, 'utf8'), before);
    }
    assert.equal((await post(a.base, 'app-public', { name: 'x'.repeat(40) })).status, 200);
    assert.equal((await post(a.base, 'nowhere', { name: 'A' })).status, 404);
  } finally { a.srv.close(); }
});

test('saving the repositories, the slots or the order keeps the name', async () => {
  const f = file(), a = await start(f);
  try {
    await post(a.base, 'Site', { name: 'The site' });
    await post(a.base, 'Site', { slots: 3 });
    assert.equal((await names(a.base)).Site, 'The site');
    const o = await fetch(`${a.base}/api/lanes/order`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: ['rest', 'Site', 'app-public'] }) });
    assert.equal(o.status, 200);
    assert.equal((await names(a.base)).Site, 'The site');
    assert.equal(JSON.parse(readFileSync(f, 'utf8')).lanes[1].name, 'The site');
  } finally { a.srv.close(); }
  const g = join(mkdtempSync(join(tmpdir(), 'of-name-')), 'outcome-factory.json');
  writeFileSync(g, JSON.stringify({ lanes: [{ id: 'web', key: 'repo', values: ['a'], slots: 1, name: 'The web' }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const b = await start(g);
  try {
    const r = await fetch(`${b.base}/api/lanes`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'repo', lanes: [{ id: 'web', values: ['a', 'b'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }], pools: [] }) });
    assert.equal(r.status, 200);
    assert.equal((await names(b.base)).web, 'The web');
    assert.equal(JSON.parse(readFileSync(g, 'utf8')).lanes[0].name, 'The web');
  } finally { b.srv.close(); }
});

test('person text names a stream by its set name, and by its id when it has none', async () => {
  const { shownOf } = await import('../src/lanes.mjs');
  assert.equal(shownOf({ id: 'app-public', name: 'The public app' }), 'The public app');
  assert.equal(shownOf({ id: 'app-public' }), 'app-public');
});
