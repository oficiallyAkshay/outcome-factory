// A save from the owner never waits for the slow look at the other end of its connection (lsof and ps take seconds at 4+ jobs):
// it is confirmed within 1 s, and when the look then names a build session the old limit is put back. A slow or refused save is logged once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { runnerChanges } from '../src/caller.mjs';

const CONFIG = { slots: 6, lanes: [{ id: 'rest', catchAll: true, slots: 6 }], adapters: { agent: { remoteSlots: { cmd: ['runner'], slots: 2, repos: ['priv'] } } } };
async function start(caller, logs) {
  const file = join(mkdtempSync(join(tmpdir(), 'of-look-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(CONFIG, null, 2) + '\n');
  const cfg = loadConfig(file), db = open();
  const agent = cliAgent({ run: async () => '', remoteSlots: cfg.adapters.agent.remoteSlots });
  const srv = createApi(db, { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: file, agent, token: 'tok', log: (...a) => logs.push(a.join(' ')), caller }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const put = (b, auth = 'Bearer tok') => fetch(`http://127.0.0.1:${srv.address().port}/api/cells/limits`, { method: 'PUT', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { db, srv, put };
}

test('an owner save is confirmed under 1 s while the look is slow, and a late build session puts the old limit back', async () => {
  let finish; const look = new Promise(r => { finish = r; });
  const logs = [], s = await start(() => look, logs);
  try {
    const t0 = Date.now(), r = await s.put({ remote: 1 });
    assert.equal(r.status, 200); assert.ok(Date.now() - t0 < 1000, `confirmed in ${Date.now() - t0} ms`);
    assert.equal(s.db.slotCount('production-mac'), 1);
    finish({ run: 'run-7', by: 'process' });
    for (let i = 0; i < 50 && s.db.slotCount('production-mac') === 1; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(s.db.slotCount('production-mac'), 2, 'the old limit is back');
    assert.ok(runnerChanges(s.db).some(c => c.refused && c.by === 'build session run-7'));
  } finally { s.srv.close(); }
});

test('a request without the owner credential still waits for the look and is refused', async () => {
  const logs = [], s = await start(async () => { await new Promise(r => setTimeout(r, 400)); return { run: 'run-8', by: 'process' }; }, logs);
  try {
    const r = await s.put({ remote: 1 }, 'Bearer nope');
    assert.equal(r.status, 401);
  } finally { s.srv.close(); }
});

test('a refused save is logged once with its route and reason', async () => {
  const logs = [], s = await start(async () => null, logs);
  try {
    assert.equal((await s.put({ nothing: 1 })).status, 400);
    const l = logs.filter(x => /^save refused: PUT \/api\/cells\/limits 400 /.test(x));
    assert.equal(l.length, 1); assert.match(l[0], /unknown limit/);
  } finally { s.srv.close(); }
});
