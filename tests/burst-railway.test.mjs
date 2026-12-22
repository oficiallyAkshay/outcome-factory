// Burst cells on Railway (adapters/agent/railway.mjs): an opened burst asks Railway, through its GraphQL API (a stand-in here), for
// the cells that waiting tickets need; the token comes from the vault and never reaches a log; a cell slow to start is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells } from '../src/place.mjs';
import { WANT, burstOf } from '../src/burst.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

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
    assert.ok(burstCells(db).every(c => /^cell-\d\.example\.invalid$/.test(c.url)));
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
