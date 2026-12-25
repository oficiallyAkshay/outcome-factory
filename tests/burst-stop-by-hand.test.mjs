// The owner's off switch for a burst: `outcome-factory burst stop` (bin/of.mjs) and POST /api/burst/stop close the open burst and
// stop every Railway cell at once, a busy one too, each stop confirmed with Railway (adapters/agent/railway.mjs stopNow). The burst
// then stays stopped until `outcome-factory burst start` (POST /api/burst/start).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { railwayCells } from '../adapters/agent/railway.mjs';
import { burstCells, takeCell } from '../src/place.mjs';
import { openBurst, burstTick, burstStopped, burstOf, WANT, LOST } from '../src/burst.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { standIn, world, TOKEN, RAILWAY } from './fixtures/railway-stand-in.mjs';

const bin = join(import.meta.dirname, '../bin/of.mjs');
const provider = s => railwayCells({ settings: { ...RAILWAY, api: s.url }, vaults: ['Builds'], reader: async () => TOKEN });

// An open burst with two cells up, one of them holding the run B1#1.
async function twoCells(w, s) {
  const p = provider(s);
  w.db.kv(WANT, 2);
  await p.tick(w.db, w.burst);
  w.tick(30_000);
  await p.tick(w.db, w.burst);
  w.db.kv(WANT, 0);
  w.db.upsertTicket({ id: 'B1', source: 'test', job: 'build', repo: 'priv' });
  assert.ok(w.db.startRun({ id: 'B1#1', ticket: 'B1', job: 'build', lane: 'x', owner: 'me' }));
  assert.ok(takeCell(w.db, 'B1#1'));
  assert.equal(s.services.size, 2);
  return p;
}

// A config folder with a database that holds that burst, and a stand-in `op` that gives the made-up token. No engine serves.
async function folder(s) {
  const dir = mkdtempSync(join(tmpdir(), 'of-burst-stop-'));
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'tools', 'op'), `#!/bin/sh\necho ${TOKEN}\n`);
  chmodSync(join(dir, 'tools', 'op'), 0o755);
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ db: 'state/of.db', adapters: { agent: { secretVaults: ['Builds'], burst: { railway: { ...RAILWAY, api: s.url } } } } }));
  mkdirSync(join(dir, 'state'));
  const w = world({}, join(dir, 'state', 'of.db'));
  await twoCells(w, s);
  w.db.close();
  const cli = (...args) => new Promise(done => {
    const c = spawn(process.execPath, [bin, ...args], { cwd: dir, env: { ...process.env, OF_HOME: join(dir, 'home'), NODE_OPTIONS: '', OP_SERVICE_ACCOUNT_TOKEN: 'made-up-vault-token-0001', PATH: `${join(dir, 'tools')}${delimiter}${process.env.PATH}` } });
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    c.on('close', status => done({ status, out, err }));
  });
  return { dir, cli, db: () => open(join(dir, 'state', 'of.db')) };
}

test('`outcome-factory burst stop` stops every cell and closes the burst', async () => {
  const s = await standIn(), f = await folder(s);
  try {
    const r = await f.cli('burst', 'stop');
    assert.equal(r.status, 0, r.err + r.out);
    assert.match(r.out, /the burst is closed; outcome-factory burst start starts it again\n2 of 2 cells confirmed gone by Railway/);
    assert.equal(s.services.size, 0, 'Railway holds no instance');
    assert.equal(s.ops('cellStop'), 2);
    assert.deepEqual([...s.auth], [`Bearer ${TOKEN}`], 'the token came from the vault');
    assert.ok(!(r.out + r.err).includes(TOKEN), 'and is in no output');
    const db = f.db();
    try {
      assert.equal(openBurst(db), null);
      assert.deepEqual(burstCells(db), []);
      assert.equal(db.kv(`${PLACE}B1#1`), null, 'the run on the busy cell lost its place');
      assert.match(db.kv(`${LOST}B1#1`), /^svc-/, 'and goes back to the queue');
      assert.deepEqual(db.kvKeys('burst:row:').map(k => JSON.parse(db.kv(k))).map(b => [b.state, b.why]), [['closed', 'by hand']]);
    } finally { db.close(); }
    // A second stop finds nothing to do.
    const again = await f.cli('burst', 'stop');
    assert.equal(again.status, 0);
    assert.match(again.out, /no burst was open\n0 of 0 cells confirmed gone/);
    assert.equal(s.ops('cellStop'), 2);
    // The burst stays stopped on the engine's next ticks, until `burst start`.
    const settings = burstOf({ railway: { ...RAILWAY, api: s.url } }), ticked = () => { const d = f.db(); try { return burstTick(d, settings); } finally { d.close(); } };
    assert.equal(ticked(), null, 'a tick opens no burst');
    const start = await f.cli('burst', 'start');
    assert.equal(start.status, 0, start.err + start.out);
    assert.match(start.out, /the burst starts again on the next tick/);
    assert.equal(ticked().state, 'starting');
    assert.match((await f.cli('burst', 'start')).out, /the burst was not stopped/);
  } finally { await s.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('a cell Railway does not confirm gone is named, with exit 1 and no alarm on that first read', async () => {
  const s = await standIn(), f = await folder(s);
  try {
    s.keep = true;
    const r = await f.cli('burst', 'stop');
    assert.equal(r.status, 1, r.err + r.out);
    assert.match(r.out, /the burst is closed[^\n]*\n0 of 2 cells confirmed gone by Railway\ncell svc-1 is NOT confirmed gone[^\n]*\ncell svc-2 is NOT confirmed gone/);
    const db = f.db();
    try {
      assert.equal(openBurst(db), null, 'the burst is closed all the same');
      assert.equal(db.alarms().filter(a => a.key.startsWith('burst:leak:')).length, 0, 'lag after a stop is no leak: no alarm that clears at once');
    } finally { db.close(); }
  } finally { await s.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('POST /api/burst/stop does the same in the serving engine, POST /api/burst/start starts it again, and both answer 409 with no burst block', async () => {
  const s = await standIn();
  const w = world(), cells = await twoCells(w, s), remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['priv'] });
  const srv = createApi(w.db, { slots: 2, token: '', agent: { remoteSlots: remote, burst: w.burst, cells } }).listen(0, '127.0.0.1');
  const bare = createApi(w.db, { slots: 2, token: '', agent: { remoteSlots: remote } }).listen(0, '127.0.0.1');
  await Promise.all([srv, bare].map(x => new Promise(r => x.once('listening', r))));
  const post = (x, what = 'stop') => fetch(`http://127.0.0.1:${x.address().port}/api/burst/${what}`, { method: 'POST' });
  try {
    assert.equal((await post(bare)).status, 409);
    assert.equal(s.services.size, 2, 'nothing stopped');
    const r = await post(srv);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { closed: true, cells: [{ id: 'svc-1', gone: true }, { id: 'svc-2', gone: true }] });
    assert.equal(s.services.size, 0);
    assert.equal(openBurst(w.db), null);
    assert.deepEqual(await (await post(srv)).json(), { closed: false, cells: [] });
    assert.equal(burstTick(w.db, w.burst), null, 'stopped: the next tick opens no burst');
    w.db.kv(WANT, 1);
    await cells.tick(w.db, w.burst);
    assert.equal(s.services.size, 0, 'and a ticket that waits starts no cell');
    assert.equal((await post(bare, 'start')).status, 409);
    assert.deepEqual(await (await post(srv, 'start')).json(), { started: true });
    assert.equal(burstStopped(w.db), null);
    assert.equal(burstTick(w.db, w.burst).state, 'starting');
    await cells.tick(w.db, w.burst);
    assert.equal(s.services.size, 1, 'started again: the ticket that waits gets its cell');
    assert.deepEqual(await (await post(srv, 'start')).json(), { started: false });
  } finally { srv.close(); bare.close(); await s.close(); }
});
