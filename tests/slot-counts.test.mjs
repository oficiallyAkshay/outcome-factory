// The slot counts: one table with one row for each change, one writer, the engine reads the table and not the file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { loadConfig } from '../src/config.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { applyCounts, setCounts, checkCounts, rowsOf, EDIT_ALARM } from '../src/slot-counts.mjs';
import { LIMIT } from '../src/burst.mjs';

const CONFIG = { slots: 6, lanes: [{ id: 'side', slots: 99 }, { id: 'rest', catchAll: true, slots: 0 }], adapters: { agent: { remoteSlots: { cmd: ['runner'], slots: 2, repos: ['priv'] }, burst: { cells: 3, maxCells: 8 } } } };
const setup = (config = CONFIG) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-slot-counts-')), file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return { dir, file, db: open() };
};
const shape = r => r.map(x => [x.name, x.old, x.new, x.source]);

async function serve(s, caller = async () => null) {
  const cfg = loadConfig(s.file);
  const agent = { remoteSlots: remoteOf(cfg.adapters.agent.remoteSlots), burst: { cells: 3, maxCells: 8 }, setRemote(r) { this.remoteSlots = remoteOf(r); } };
  const srv = createApi(s.db, { lanes: cfg.lanes, slots: cfg.machineSlots, pools: cfg.pools, configFile: s.file, agent, token: '', log: () => {}, caller }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, call: (method, path, b) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }) };
}

test('each count written through the API and the command reads one change row with old value, new value and source', async () => {
  const s = setup(), a = await serve(s);
  try {
    assert.equal((await a.call('PUT', '/api/config/slots', { total: 8, remote: 2 })).status, 200);
    assert.equal((await a.call('PUT', '/api/cells/limits', { remote: 3, burst: 5 })).status, 200);
    setCounts(s.db, s.file, { total: 10 }, 'command');
    assert.deepEqual(shape(rowsOf(s.db)), [
      ['total', null, 6, 'first start'], ['other-mac', null, 2, 'first start'], ['railway', null, 3, 'first start'],
      ['total', 6, 8, 'app or API'], ['other-mac', 2, 3, 'app or API'], ['railway', 3, 5, 'app or API'], ['total', 8, 10, 'command'],
    ]);
    const saved = JSON.parse(readFileSync(s.file, 'utf8'));
    assert.deepEqual([saved.slots, saved.adapters.agent.remoteSlots.slots, saved.adapters.agent.burst.cells], [10, 3, 5], 'the file shows the same numbers');
    setCounts(s.db, s.file, { total: 10 }, 'command');
    assert.equal(rowsOf(s.db).length, 7, 'the value already in force adds no row');
    setCounts(s.db, s.file, { railway: null }, 'command');
    assert.equal(rowsOf(s.db).length, 7, 'null goes back to the value in the file, which is the count in force');
  } finally { a.srv.close(); }
});

test('the command writes the count through the one function and refuses a build session', () => {
  const s = setup(), bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const run = (args, env = {}) => { try { return { out: execFileSync('node', [bin, '--config', s.file, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 }; } catch (e) { return { out: `${e.stdout}${e.stderr}`, code: e.status }; } };
  const refused = run(['slots', 'set', 'total', '9'], { OF_RUN: 'run-1' });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /build session may not change slot counts/);
});

test('an edit of a count in the settings file after the first start changes nothing, records nothing and raises one alarm that names the command', () => {
  const s = setup();
  applyCounts(loadConfig(s.file), s.db);
  const first = shape(rowsOf(s.db));
  assert.equal(first.length, 3);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 0);
  writeFileSync(s.file, JSON.stringify({ ...CONFIG, slots: 12 }));
  let cfg = applyCounts(loadConfig(s.file), s.db);
  assert.equal(cfg.slots, 6, 'the count in force is unchanged');
  assert.deepEqual(shape(rowsOf(s.db)), first, 'no new change row');
  cfg = applyCounts(loadConfig(s.file), s.db);
  const al = s.db.alarms().find(x => x.key === EDIT_ALARM);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 1, 'one alarm, not one for each reload');
  assert.match(al.text, /file holds 12/);
  assert.match(al.text, /outcome-factory slots set total/);
  writeFileSync(s.file, JSON.stringify(CONFIG));
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 0, 'the alarm clears when the file matches');
});

test('a write from a build session and a value over its bound are refused with no row', async () => {
  const s = setup(), session = await serve(s, async () => ({ run: 'run-7', by: 'header' }));
  try {
    assert.equal((await session.call('PUT', '/api/config/slots', { total: 8, remote: 1 })).status, 403);
    assert.equal((await session.call('PUT', '/api/cells/limits', { remote: 1 })).status, 403);
  } finally { session.srv.close(); }
  const a = await serve(s);
  try {
    for (const [path, b] of [['/api/config/slots', { total: 1001, remote: 0 }], ['/api/config/slots', { total: 4, remote: 5 }], ['/api/cells/limits', { burst: 9 }], ['/api/cells/limits', { remote: 7 }]])
      assert.equal((await a.call('PUT', path, b)).status, 400, JSON.stringify(b));
    assert.throws(() => setCounts(s.db, s.file, { total: 0 }, 'command'), /1 to 1000/);
    assert.throws(() => setCounts(s.db, s.file, { 'other-mac': 7 }, 'command'), /at most total/);
    assert.throws(() => setCounts(s.db, s.file, { railway: 9 }, 'command'), /0 to 8/);
    assert.throws(() => setCounts(s.db, s.file, { total: 5 }, 'hand'), /source/);
  } finally { a.srv.close(); }
  assert.deepEqual(rowsOf(s.db), [], 'a refused write leaves no row, not even a seed');
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), CONFIG);
});

test('the first start seeds from what is in force, a board override wins, an other Mac count over the total is seeded as the total with one alarm, and the override rows go', () => {
  const s = setup();
  s.db.kv(`${LIMIT}remote`, 9);
  s.db.kv(`${LIMIT}burst`, 4);
  applyCounts(loadConfig(s.file), s.db);
  assert.deepEqual(shape(rowsOf(s.db)), [['total', null, 6, 'first start'], ['other-mac', null, 6, 'first start'], ['railway', null, 4, 'first start']]);
  assert.equal(s.db.alarmed('slot-counts:seed').count, 1);
  assert.deepEqual(s.db.kvKeys(LIMIT), []);
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(rowsOf(s.db).length, 3, 'a second start seeds nothing');
});

test('a start that stopped halfway seeds the missing names at the next start', () => {
  const s = setup();
  s.db.slotAdd({ name: 'total', old: null, value: 6, source: 'first start' });
  s.db.kv(`${LIMIT}burst`, 2);
  applyCounts(loadConfig(s.file), s.db);
  assert.deepEqual(shape(rowsOf(s.db)).map(r => r[0]), ['total', 'other-mac', 'railway']);
  assert.equal(s.db.slotCount('railway'), 2);
});

test('slots check --counts counts a row with another source, a row whose old value breaks the chain, a count that differs and no record', () => {
  const s = setup();
  assert.equal(checkCounts(s.db, { total: 6 }), 1, 'no record');
  applyCounts(loadConfig(s.file), s.db);
  const used = { total: 6, 'other-mac': 2, railway: 3 };
  assert.equal(checkCounts(s.db, used), 0);
  assert.equal(checkCounts(s.db, null), 1, 'the engine gives no counts');
  assert.equal(checkCounts(s.db, { ...used, total: 7 }), 1, 'a count that differs from its newest record');
  s.db.slotAdd({ name: 'total', old: 6, value: 7, source: 'hand edit' });
  assert.equal(checkCounts(s.db, { ...used, total: 7 }), 1, 'another source');
  s.db.slotAdd({ name: 'total', old: 3, value: 8, source: 'command' });
  assert.equal(checkCounts(s.db, { ...used, total: 8 }), 2, 'an old value that breaks the chain');
});
