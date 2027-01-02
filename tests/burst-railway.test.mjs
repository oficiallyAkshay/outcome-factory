// Burst cells on Railway (adapters/agent/railway.mjs): an opened burst asks Railway, through its GraphQL API (a stand-in here), for
// the cells that waiting tickets need; the token comes from the vault and never reaches a log; a cell slow to start is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells } from '../src/place.mjs';
import { WANT, CELL, burstOf } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';
import { clock as said } from '../src/time.mjs';

const provider = (s, log = () => {}, reads = []) => railwayCells({ settings: { ...RAILWAY, api: s.url, upMinutes: 10 }, vaults: ['Builds'], reader: async ref => { reads.push(ref); return TOKEN; }, log });

test('burst-opened asks Railway for `cells` instances through a stand-in API', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    const p = provider(s);
    db.kv(WANT, burst.cells); // four tickets wait for a cell
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), burst.cells, 'one start for each cell asked');
    assert.ok(s.calls.filter(c => c.op === 'cellStart').every(c => c.v.service === 'svc-template' && c.v.environment === 'env-1'));
    assert.deepEqual(burstCells(db).map(c => c.state), ['starting', 'starting', 'starting', 'starting']);
    tick(30_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => c.state), ['up', 'up', 'up', 'up'], 'each instance that reads up is a slot');
    assert.ok(burstCells(db).every(c => /^https:\/\/cell-\d\.example\.invalid$/.test(c.url)), 'the address the job runner takes: https and the host');
    await p.tick(db, burst);
    assert.equal(s.ops('cellStart'), 4, 'cells that are up and free serve the waiting tickets: no more starts');
  } finally { await s.close(); }
});

test('the token is read from the vault and never appears in the log', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world();
    const lines = [], reads = [];
    const p = provider(s, l => lines.push(l), reads);
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(reads, [RAILWAY.token], 'read once, from the vault item the settings name');
    assert.deepEqual([...s.auth], [`Bearer ${TOKEN}`]);
    s.echo = true; // Railway answers with an error that quotes the header
    await p.tick(db, burst);
    assert.ok(lines.length >= 2 && lines.some(l => /Railway refused the call/.test(l)), lines.join('\n'));
    for (const l of [...lines, ...db.alarms().map(a => a.text)]) assert.ok(!l.includes(TOKEN), `the token is in: ${l}`);
    assert.equal(reads.length, 1, 'the value is held in the process, not read again');
    // A vault the config does not allow is refused before anything is read.
    assert.throws(() => railwayCells({ settings: RAILWAY, vaults: ['Other'], reader: async () => TOKEN }), /does not allow/);
    // The settings name where the token is, never the token itself.
    assert.throws(() => burstOf({ railway: { ...RAILWAY, token: 'raw-token-in-the-file' } }), /token must name \{ vault, item, field \}/);
  } finally { await s.close(); }
});

test('an instance that is not up in 10 minutes is dropped, the burst goes on with the rest', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    const p = provider(s);
    db.kv(WANT, 1);
    s.slow = true;
    await p.tick(db, burst); // svc-1 never comes up
    s.slow = false;
    tick(60_000);
    db.kv(WANT, 2);
    await p.tick(db, burst); // svc-1 still starting; svc-2 starts
    tick(60_000);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => [c.id, c.state]), [['svc-1', 'starting'], ['svc-2', 'up']]);
    tick(9 * 60_000);
    db.kv(WANT, 1); // one ticket still waits: svc-2 serves it
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => [c.id, c.state]), [['svc-2', 'up']], 'svc-1 is dropped after 10 minutes');
    assert.equal(s.services.has('svc-1'), false, 'and removed from Railway');
    assert.equal(db.alarms().length, 0);
  } finally { await s.close(); }
});

test('the engine makes the Railway provider from burst.railway, and none without it', async () => {
  const { buildEngine } = await import('../src/engine.mjs');
  const railway = RAILWAY;
  const made = await buildEngine({ adapters: { agent: { secretVaults: ['Builds'], burst: { endsAt: '2099-01-01T00:00:00Z', railway } } }, db: '/nonexistent/x.db', runbooks: {} });
  assert.equal(typeof made.adapters.agent.cells.tick, 'function');
  const plain = await buildEngine({ adapters: { agent: { burst: { endsAt: '2099-01-01T00:00:00Z' } } }, db: '/nonexistent/x.db', runbooks: {} });
  assert.equal(plain.adapters.agent.cells, undefined);
  await assert.rejects(buildEngine({ adapters: { agent: { burst: { endsAt: '2099-01-01T00:00:00Z', railway } } }, db: '/nonexistent/x.db', runbooks: {} }), /does not allow/, 'a vault the config does not allow stops the start');
});

// Railway's live shape (2026-12-22): serviceDuplicate answers with the template's own id, and the copy shows seconds later with no
// code and no address. The engine once took the template for the cell, so a stop would have deleted the template service.
test('a start finds the copy Railway made, never the template, and gives it an address and the code', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    s.lag = 2; // the copy shows on the third list call after the duplicate
    const runs = [];
    const run = async (cmd, args, o) => { runs.push({ cmd, args, cwd: o?.cwd, token: o?.env?.RAILWAY_API_TOKEN }); return ''; };
    const upload = { repo: '/made/up/repo', ref: 'origin/main', paths: ['svc', 'railway.json'], cli: 'railway' };
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url, upload }, vaults: ['Builds'], reader: async () => TOKEN, run, wait: 1 });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db).map(c => c.id), ['svc-1'], 'the cell is the copy, not the template');
    assert.equal(s.ops('cellDomain'), 1, 'the copy gets an address');
    const up = runs.find(r => r.cmd === 'railway');
    assert.deepEqual(up?.args, ['up', '--detach', '--project', 'proj-1', '--environment', 'env-1', '--service', 'svc-1'], 'the code is uploaded into the copy');
    assert.equal(up.token, TOKEN);
    assert.deepEqual(runs.find(r => r.cmd === 'git').args.slice(0, 2), ['-C', '/made/up/repo']);
    assert.ok(!runs.some(r => r.cwd === undefined && r.cmd === 'railway'), 'the upload runs in its own folder');
    tick(30_000);
    await p.tick(db, burst);
    assert.equal(burstCells(db)[0].url, 'https://cell-1.example.invalid');
    tick(burst.idleMinutes * 60_000);
    db.kv(WANT, 0);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db), [], 'the idle copy stops');
    assert.equal(s.templateGone, undefined, 'the template service is never deleted');
  } finally { await s.close(); }
});

test('a cell record that names the template service is dropped and the template is kept', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world();
    const p = provider(s);
    db.kv(`burst:cell:svc-template`, JSON.stringify({ id: 'svc-template', state: 'up', url: 'https://t.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
    const r = await p.stopNow(db, 'by hand');
    assert.deepEqual(r.cells, [{ id: 'svc-template', gone: true }]);
    assert.equal(s.ops('cellStop'), 0, 'no delete is sent for the template');
    assert.deepEqual(burstCells(db), []);
  } finally { await s.close(); }
});

// The live store held an up, free record of the template from the first start. A tick must drop it at once: kept, a waiting
// ticket would take the template service as its cell, and its cost would count against the burst until it idled out.
test('the first tick drops an up record of the template service, so no run takes it', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world();
    const lines = [];
    const p = provider(s, l => lines.push(l));
    s.services.set('svc-template', { status: 'SUCCESS', url: 't.example.invalid', n: 0 }); // live, the template is deployed and reads up
    db.kv(`burst:cell:svc-template`, JSON.stringify({ id: 'svc-template', state: 'up', url: 'https://t.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db), [], 'the record is gone after one tick');
    assert.equal(s.ops('cellStop'), 0, 'no delete is sent for the template');
    assert.ok(lines.some(l => /named the template service/.test(l)), lines.join('\n'));
  } finally { await s.close(); }
});

test('a copy Railway never shows is a failed start, and a copy whose upload fails is removed', async () => {
  const s = await standIn();
  try {
    const { db, burst } = world();
    const lines = [];
    s.lag = 1000;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, wait: 1, tries: 3, log: l => lines.push(l) });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    assert.deepEqual(burstCells(db), []);
    assert.ok(lines.some(l => /made no copy/.test(l)), lines.join('\n'));
    s.lag = 0;
    const bad = railwayCells({ settings: { ...RAILWAY, api: s.url, upload: { repo: '/r', paths: ['a'] } }, vaults: ['Builds'], reader: async () => TOKEN, run: async () => { throw new Error('upload refused'); } });
    await bad.tick(db, burst);
    const copies = [...s.services.keys()];
    assert.ok(copies.length === 0 || (await (async () => { await bad.tick(db, burst); return s.services.size; })()) === 0, 'the copy with no code is removed');
    assert.ok(!burstCells(db).some(c => c.state === 'up' || c.state === 'starting'));
  } finally { await s.close(); }
});

// Live (2026-12-22): the engine ticks about every two seconds, and each tick read Railway; past Railway's hourly limit every call
// answered 429, so a cell the engine stopped stayed up and billing, and no new cell started, for as long as the engine kept asking.
test('a 429 holds every Railway call until its Retry-After: the ticks in that time make no call', async () => {
  const s = await standIn();
  try {
    const w = world(), lines = [];
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, now: w.now, log: l => lines.push(l) });
    w.db.kv(WANT, 1);
    s.limit = 120;
    await p.tick(w.db, w.burst);
    assert.equal(s.calls.length, 1, 'the first call is refused');
    for (let i = 0; i < 5; i++) { w.tick(2000); await p.tick(w.db, w.burst); }
    assert.equal(s.calls.length, 1, 'no call reaches Railway before the Retry-After');
    assert.equal(lines.filter(l => l.includes(`Railway asked to wait until ${said(Date.parse('2026-12-22T12:02:01Z'), { now: w.now() })},`)).length, 1, lines.join('\n'));
    await assert.rejects(p.api.stop('svc-1'), /no call made/, 'a stop by hand in that time reaches no network either');
    s.limit = 0;
    w.tick(120_000);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellStart'), 1, 'after the wait the cell starts');
  } finally { await s.close(); }
});

test('the engine reads Railway at most once every 30 seconds', async () => {
  const s = await standIn();
  try {
    const w = world();
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, paceMs: 30_000 });
    w.db.kv(WANT, 1);
    await p.tick(w.db, w.burst);
    const n = s.calls.length;
    for (let i = 0; i < 14; i++) { w.tick(2000); await p.tick(w.db, w.burst); }
    assert.equal(s.calls.length, n, 'ticks within 30 seconds make no call');
    w.tick(2000);
    await p.tick(w.db, w.burst);
    assert.equal(s.ops('cellHealth'), 1, 'the tick after 30 seconds reads the cell');
    const { buildEngine } = await import('../src/engine.mjs');
    const made = await buildEngine({ adapters: { agent: { secretVaults: ['Builds'], burst: { endsAt: '2099-01-01T00:00:00Z', railway: RAILWAY } } }, db: '/nonexistent/x.db', runbooks: {} });
    assert.equal(made.adapters.agent.cells.paceMs, 30_000, 'the live engine sets the pace');
  } finally { await s.close(); }
});

test('a cell removal reads the cell records first, and a failed read still removes the cell', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    const seen = [];
    const mine = rescue => railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, rescue });
    const p = mine(async c => { seen.push({ id: c.id, stopsBefore: s.ops('cellStop') }); });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const id = burstCells(db)[0].id;
    await p.stopNow(db, 'by hand');
    assert.deepEqual(seen, [{ id, stopsBefore: 0 }], 'the records are read once, before the delete');
    assert.ok(s.ops('cellStop') >= 1);
  } finally { await s.close(); }
});

test('a rescue that fails holds nothing: the cell is still removed', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, rescue: async () => { throw new Error('no answer'); } });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const r = await p.stopNow(db, 'by hand');
    assert.ok(r.cells.length === 1 && r.cells.every(c => c.gone), 'the cell is removed');
    assert.equal(s.ops('cellStop'), 1);
  } finally { await s.close(); }
});

test('a cell whose records were not read is kept and asked again, and marked read once they are', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    let n = 0;
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, rescue: async () => ({ sent: ++n >= 2 }) });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const id = burstCells(db)[0].id;
    db.kvJson(`${CELL}${id}`, { ...burstCells(db)[0], state: 'stopping', why: 'job done', tries: 0, nextAt: db.now(), stopAt: db.now() });
    await p.tick(db, burst);
    assert.equal(s.ops('cellStop'), 0, 'the first failed read keeps the cell');
    for (let i = 0; i < 6 && burstCells(db).length; i++) { tick(2 * 60_000); await p.tick(db, burst); }
    assert.ok(n >= 2, 'the read was tried again after the first failure');
    assert.equal(s.ops('cellStop') >= 1, true);
    assert.equal(burstCells(db).some(c => c.id === id), false, 'the cell is gone from the list');
  } finally { await s.close(); }
});

test('Railway confirms a cell gone: its removal is recorded once', async () => {
  const s = await standIn();
  try {
    const { db, burst, tick } = world();
    const removed = [];
    const p = railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN, rescue: async () => ({ sent: true }), removed: async c => { removed.push(c.id); } });
    db.kv(WANT, 1);
    await p.tick(db, burst);
    tick(30_000);
    await p.tick(db, burst);
    const id = burstCells(db)[0].id;
    await p.stopNow(db, 'by hand');
    assert.deepEqual(removed, [id]);
  } finally { await s.close(); }
});
