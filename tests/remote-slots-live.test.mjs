// Remote slot settings apply with no restart: a config reload (and PUT /api/config/slots) gives the agent adapter the new
// adapters.agent.remoteSlots, and the placing rule reads them at the next placement. A lower count stops no run there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig, restartKeys } from '../src/config.mjs';
import { routedAgent } from '../src/engine.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { placeRun } from '../src/place.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';

const far = (slots, more = {}) => ({ cmd: ['runner'], slots, repos: ['priv'], ...more });
const total = 12;

function board() {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  const add = id => { db.upsertTicket({ id, source: 'test', job: 'build', repo: 'priv' }); return db.ticket(id); };
  const start = id => { assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' })); db.kv(`${PLACE}${id}#1`, 'remote'); };
  return { db, add, start };
}

test('a lower remote count stops no run there, and no new run goes there until 4 or fewer run', () => {
  const { db, add, start } = board();
  const agent = routedAgent({ priv: { path: '/nowhere', github: 'o/priv' } }, { remoteSlots: far(6) });
  for (let i = 1; i <= 6; i++) { assert.equal(placeRun(db, add(`R${i}`), { remote: agent.remoteSlots, total }), 'remote'); start(`R${i}`); }
  assert.equal(agent.setRemote(far(4)), true, 'the reload hands the new settings to the agent adapter');
  assert.equal(agent.remoteSlots.slots, 4);
  assert.equal(agent.setRemote(far(4)), false, 'the same settings again change nothing');
  for (let i = 1; i <= 6; i++) assert.equal(db.run(`R${i}#1`).state, 'running', 'a lower count stops no run');
  assert.equal(placeRun(db, add('N1'), { remote: agent.remoteSlots, total }), null, '6 run there: no new remote placement, and a new run waits rather than take this Mac');
  db.moveRun('R1#1', ['running'], 'done');
  assert.equal(placeRun(db, db.ticket('N1'), { remote: agent.remoteSlots, total }), null, '5 run there: still none, and it waits for the other machine');
  db.moveRun('R2#1', ['running'], 'done');
  assert.equal(placeRun(db, db.ticket('N1'), { remote: agent.remoteSlots, total }), null, '4 run there: the cells are full, so it waits');
  db.moveRun('R3#1', ['running'], 'done');
  assert.equal(placeRun(db, db.ticket('N1'), { remote: agent.remoteSlots, total }), 'remote', '3 run there: a cell is free');
});

test('a higher remote count: the next listed run takes a remote cell', () => {
  const { db, add, start } = board();
  const agent = cliAgent({ run: async () => '', remoteSlots: far(4) });
  for (let i = 1; i <= 4; i++) { assert.equal(placeRun(db, add(`R${i}`), { remote: agent.remoteSlots, total }), 'remote'); start(`R${i}`); }
  assert.equal(placeRun(db, add('N1'), { remote: agent.remoteSlots, total }), null, 'the 4 cells are full: it waits for them');
  agent.setRemote(far(6));
  assert.equal(placeRun(db, db.ticket('N1'), { remote: agent.remoteSlots, total }), 'remote');
});

test('the repository list and the home repository apply live too, and none of the settings needs a restart', () => {
  const { db, add } = board();
  const agent = routedAgent({ priv: { path: '/nowhere', github: 'o/priv' }, other: { path: '/nowhere2', github: 'o/other' } }, { remoteSlots: far(2) });
  db.upsertTicket({ id: 'O1', source: 'test', job: 'build', repo: 'other' });
  db.upsertTicket({ id: 'H1', source: 'test', job: 'audit' });
  assert.equal(placeRun(db, db.ticket('O1'), { remote: agent.remoteSlots, total }), 'local');
  assert.equal(placeRun(db, db.ticket('H1'), { remote: agent.remoteSlots, total }), 'local', 'no home repository: a run with no repository is local');
  agent.setRemote(far(2, { repos: ['priv', 'other'], home: 'priv' }));
  assert.equal(placeRun(db, db.ticket('O1'), { remote: agent.remoteSlots, total }), 'remote');
  assert.equal(placeRun(db, db.ticket('H1'), { remote: agent.remoteSlots, total }), 'remote');
  agent.setRemote(undefined);
  assert.equal(agent.remoteSlots, null, 'settings taken out: remote slots are off');
  assert.equal(placeRun(db, add('P1'), { remote: agent.remoteSlots, total }), 'local');
  const text = r => ({ text: JSON.stringify({ slots: 6, adapters: { repos: { priv: { path: 'p', github: 'o/priv' } }, agent: { remoteSlots: r } } }) });
  assert.deepEqual(restartKeys(text(far(6)), text(far(4, { repos: ['priv', 'other'], home: 'priv' }))), [], 'a reload applies it with no restart');
});

const CONFIG = { slots: 6, lanes: [{ id: 'Engine', slots: 4 }, { id: 'rest', catchAll: true, slots: 6 }], adapters: { agent: { remoteSlots: far(2) } } };
async function start(body = CONFIG) {
  const file = join(mkdtempSync(join(tmpdir(), 'of-slots-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(body, null, 2) + '\n');
  const cfg = loadConfig(file);
  const agent = cliAgent({ run: async () => '', remoteSlots: cfg.adapters.agent?.remoteSlots });
  const srv = createApi(open(), { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: file, agent }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const put = b => fetch(`${base}/api/config/slots`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { file, srv, base, put };
}

test('PUT /api/config/slots refuses a bad body with the rule that failed, and the file stays', async () => {
  const s = await start();
  const before = readFileSync(s.file, 'utf8');
  try {
    for (const [b, rule] of [
      [{ total: 4 }, 'unknown field'],
      [{ 'production-mac': -1 }, 'below 0'],
      [{ 'this-mac': 'ten' }, 'this-mac: expected integer'],
      [{}, 'fewer than 1 fields'],
    ]) {
      const r = await s.put(b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.match((await r.json()).error, new RegExp(rule.replace(/[$.]/g, "\\$&")), JSON.stringify(b));
      assert.equal(readFileSync(s.file, 'utf8'), before, 'the file is unchanged');
    }
  } finally { s.srv.close(); }
});

test('PUT /api/config/slots writes both counts, and GET /api/cells shows the new layout at once', async () => {
  const s = await start();
  try {
    const r = await s.put({ 'production-mac': 4, 'this-mac': 6 });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { 'production-mac': 4, railway: null, 'this-mac': 6 });
    const saved = JSON.parse(readFileSync(s.file, 'utf8'));
    assert.equal(saved.slots, 10);
    assert.equal(saved.adapters.agent.remoteSlots.slots, 4);
    assert.deepEqual(saved.adapters.agent.remoteSlots.cmd, ['runner'], 'the other remote settings stay');
    const cells = await (await fetch(`${s.base}/api/cells`)).json();
    assert.equal(cells.local.length, 6);
    assert.equal(cells.remote.length, 4);
    assert.deepEqual(restartKeys(loadConfig(s.file), { text: JSON.stringify(CONFIG) }), [], 'the engine takes the write with no restart');
  } finally { s.srv.close(); }
});

test('PUT /api/config/slots: remote cells need remote settings, and lanes with their own slots keep their sum', async () => {
  const none = await start({ slots: 6, lanes: [{ id: 'Engine', slots: 4 }, { id: 'rest', catchAll: true, slots: 2 }] });
  try {
    assert.equal((await none.put({ 'production-mac': 2 })).status, 409);
    assert.equal((await none.put({ 'this-mac': 6 })).status, 200, 'this machine alone needs no remote settings');
  } finally { none.srv.close(); }
  const fixed = await start({ lanes: [{ id: 'a', key: 'repo', values: ['a'], slots: 3 }], adapters: { agent: { remoteSlots: far(1) } } });
  try {
    const r = await fixed.put({ 'this-mac': 10 });
    assert.equal(r.status, 200, 'a count above the lanes\' own slots is accepted: no total caps a machine');
  } finally { fixed.srv.close(); }
});
