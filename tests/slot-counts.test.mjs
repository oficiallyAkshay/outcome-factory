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
import { applyCounts, setCounts, checkThreeCounts, usedCounts, rowsOf, EDIT_ALARM } from '../src/slot-counts.mjs';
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
    assert.equal((await a.call('PUT', '/api/config/slots', { 'this-mac': 6 })).status, 200);
    assert.equal((await a.call('PUT', '/api/cells/limits', { remote: 3, burst: 5 })).status, 200);
    setCounts(s.db, s.file, { 'this-mac': 10 }, 'command');
    assert.deepEqual(shape(rowsOf(s.db)), [
      ['production-mac', null, 2, 'first start'], ['railway', null, 3, 'first start'], ['this-mac', null, 4, 'first start'],
      ['this-mac', 4, 6, 'app or API'], ['production-mac', 2, 3, 'app or API'], ['railway', 3, 5, 'app or API'], ['this-mac', 6, 10, 'command'],
    ]);
    const saved = JSON.parse(readFileSync(s.file, 'utf8'));
    assert.deepEqual([saved.adapters.agent.remoteSlots.slots, saved.adapters.agent.burst.cells], [3, 5], 'the file shows the same numbers');
    setCounts(s.db, s.file, { 'this-mac': 10 }, 'command');
    assert.equal(rowsOf(s.db).length, 7, 'the value already in force adds no row');
    setCounts(s.db, s.file, { railway: null }, 'command');
    assert.equal(rowsOf(s.db).length, 7, 'null goes back to the value in the file, which is the count in force');
  } finally { a.srv.close(); }
});

test('a set of each count leaves the other two as they were, and a count above the old total is accepted', () => {
  for (const name of ['production-mac', 'railway', 'this-mac']) {
    const s = setup();
    applyCounts(loadConfig(s.file), s.db);
    const before = Object.fromEntries(['production-mac', 'railway', 'this-mac'].map(n => [n, s.db.slotCount(n)]));
    const to = name === 'railway' ? 7 : 40;
    setCounts(s.db, s.file, { [name]: to }, 'command');
    for (const n of Object.keys(before)) assert.equal(s.db.slotCount(n), n === name ? to : before[n], `${name} set, ${n}`);
    assert.equal(rowsOf(s.db).filter(r => r.source === 'command').length, 1, 'one row for one count');
  }
  const s = setup();
  setCounts(s.db, s.file, { 'production-mac': 30 }, 'command'); // the old other-mac rule (at most the total of 6) is gone
  assert.equal(s.db.slotCount('production-mac'), 30);
});

test('the rows of the old total and share are converted once and kept as the record', () => {
  const s = setup();
  s.db.slotAdd({ name: 'total', old: null, value: 6, source: 'first start' });
  s.db.slotAdd({ name: 'other-mac', old: null, value: 2, source: 'first start' });
  s.db.slotAdd({ name: 'total', old: 6, value: 9, source: 'command' });
  s.db.slotAdd({ name: 'railway', old: null, value: 3, source: 'first start' });
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(s.db.slotCount('this-mac'), 7, 'this-mac is the old total less the old other-mac');
  assert.equal(s.db.slotCount('production-mac'), 2, 'production-mac is the old other-mac');
  assert.equal(s.db.slotCount('railway'), 3, 'railway as it is');
  assert.equal(rowsOf(s.db).length, 6, 'the old rows stay and two rows are added');
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(rowsOf(s.db).length, 6, 'a second start converts nothing');
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 2, railway: 3, 'this-mac': 7 }), 0);
});

test('no code path reads a total or a share of one as a machine count', () => {
  const read = f => readFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), 'utf8');
  const code = read('src/slot-counts.mjs').split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  const uses = [...code.matchAll(/'(total|other-mac)'/g)];
  assert.equal(uses.length, 4, 'only the conversion of the old rows and the check name them');
  for (const f of ['src/api.mjs', 'src/sheets.mjs', 'adapters/agent/cells.mjs', 'bin/of.mjs']) assert.ok(!/(slotCount|inForce)\([^)]*'(total|other-mac)'/.test(read(f)), f);
  assert.ok(!/at most total/.test(read('src/slot-counts.mjs')));
});

test('the command writes the count through the one function and refuses a build session', () => {
  const s = setup(), bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  // OF_HOME: an engine that runs on the machine of the test is not this board's engine, so the command must not find it.
  const run = (args, env = {}) => { try { return { out: execFileSync('node', [bin, '--config', s.file, ...args], { env: { ...process.env, OF_HOME: s.dir, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 }; } catch (e) { return { out: `${e.stdout}${e.stderr}`, code: e.status }; } };
  const refused = run(['slots', 'set', 'this-mac', '9'], { OF_RUN: 'run-1' });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /build session may not change slot counts/);
  assert.equal(run(['slots', 'set', 'total', '9']).code, 1, 'total is no count');
  const done = run(['slots', 'set', 'this-mac', '9']);
  assert.equal(done.code, 0);
  assert.match(done.out, /this-mac is 9/);
  assert.equal(run(['slots', 'check', '--three-counts']).out.trim(), '1', 'no engine runs here, so no counts are used');
});

test('an edit of a count in the settings file after the first start changes nothing, records nothing and raises one alarm that names the command', () => {
  const s = setup();
  applyCounts(loadConfig(s.file), s.db);
  const first = shape(rowsOf(s.db));
  assert.equal(first.length, 3);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 0);
  writeFileSync(s.file, JSON.stringify({ ...CONFIG, adapters: { agent: { ...CONFIG.adapters.agent, remoteSlots: { ...CONFIG.adapters.agent.remoteSlots, slots: 5 } } } }));
  const cfg = applyCounts(loadConfig(s.file), s.db);
  assert.equal(cfg.adapters.agent.remoteSlots.slots, 2, 'the count in force is unchanged');
  assert.deepEqual(shape(rowsOf(s.db)), first, 'no new change row');
  applyCounts(loadConfig(s.file), s.db);
  const al = s.db.alarms().find(x => x.key === EDIT_ALARM);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 1, 'one alarm, not one for each reload');
  assert.match(al.text, /file holds 5/);
  assert.match(al.text, /outcome-factory slots set production-mac/);
  writeFileSync(s.file, JSON.stringify(CONFIG));
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(s.db.alarmed(EDIT_ALARM).count, 0, 'the alarm clears when the file matches');
});

test('a write from a build session and a value over its bound are refused with no row', async () => {
  const s = setup(), session = await serve(s, async () => ({ run: 'run-7', by: 'header' }));
  try {
    assert.equal((await session.call('PUT', '/api/config/slots', { 'this-mac': 8 })).status, 403);
    assert.equal((await session.call('PUT', '/api/cells/limits', { remote: 1 })).status, 403);
  } finally { session.srv.close(); }
  const a = await serve(s);
  try {
    for (const [path, b] of [['/api/config/slots', { 'this-mac': 1001 }], ['/api/config/slots', { total: 4 }], ['/api/config/slots', { 'this-mac': -1 }], ['/api/cells/limits', { burst: 9 }]])
      assert.equal((await a.call('PUT', path, b)).status, 400, JSON.stringify(b));
    assert.throws(() => setCounts(s.db, s.file, { 'this-mac': 1001 }, 'command'), /0 to 1000/);
    assert.throws(() => setCounts(s.db, s.file, { total: 4 }, 'command'), /unknown count/);
    assert.throws(() => setCounts(s.db, s.file, { railway: 9 }, 'command'), /0 to 8/);
    assert.throws(() => setCounts(s.db, s.file, { 'this-mac': 5 }, 'hand'), /source/);
  } finally { a.srv.close(); }
  assert.deepEqual(rowsOf(s.db), [], 'a refused write leaves no row, not even a seed');
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), CONFIG);
});

test('the first start seeds from what is in force, a board override wins, and the override rows go', () => {
  const s = setup();
  s.db.kv(`${LIMIT}remote`, 9);
  s.db.kv(`${LIMIT}burst`, 4);
  applyCounts(loadConfig(s.file), s.db);
  assert.deepEqual(shape(rowsOf(s.db)), [['production-mac', null, 9, 'first start'], ['railway', null, 4, 'first start'], ['this-mac', null, 4, 'first start']]);
  assert.deepEqual(s.db.kvKeys(LIMIT), []);
  applyCounts(loadConfig(s.file), s.db);
  assert.equal(rowsOf(s.db).length, 3, 'a second start seeds nothing');
});

test('a start that stopped halfway seeds the missing names at the next start', () => {
  const s = setup();
  s.db.slotAdd({ name: 'this-mac', old: null, value: 4, source: 'first start' });
  s.db.kv(`${LIMIT}burst`, 2);
  applyCounts(loadConfig(s.file), s.db);
  assert.deepEqual(shape(rowsOf(s.db)).map(r => r[0]).sort(), ['production-mac', 'railway', 'this-mac']);
  assert.equal(s.db.slotCount('railway'), 2);
});

test('slots check --three-counts prints 0 on a clean board and 1 for each planted fault', () => {
  const s = setup();
  assert.equal(checkThreeCounts(s.db, { 'this-mac': 4 }), 1, 'no record');
  applyCounts(loadConfig(s.file), s.db);
  const used = { 'production-mac': 2, railway: 3, 'this-mac': 4 };
  assert.equal(checkThreeCounts(s.db, used), 0);
  assert.equal(checkThreeCounts(s.db, null), 1, 'the engine gives no counts');
  assert.equal(checkThreeCounts(s.db, { ...used, 'this-mac': 5 }), 1, 'a count that differs from its newest record');
  const { railway, ...short } = used;
  assert.equal(checkThreeCounts(s.db, short), 0, 'a count the config does not have is no fault');
  assert.equal(checkThreeCounts(s.db, { ...used, total: 6 }), 1, 'a total the engine still uses');
  s.db.slotAdd({ name: 'this-mac', old: 4, value: 5, source: 'hand edit' });
  assert.equal(checkThreeCounts(s.db, { ...used, 'this-mac': 5 }), 1, 'another source');
  s.db.slotAdd({ name: 'this-mac', old: 3, value: 6, source: 'command' });
  assert.equal(checkThreeCounts(s.db, { ...used, 'this-mac': 6 }), 2, 'an old value that breaks the chain');
  s.db.slotAdd({ name: 'total', old: 6, value: 7, source: 'command' });
  assert.equal(checkThreeCounts(s.db, { ...used, 'this-mac': 6 }), 3, 'a total written after the conversion');
  s.db.slotAdd({ name: 'spare', old: null, value: 1, source: 'command' });
  assert.equal(checkThreeCounts(s.db, { ...used, 'this-mac': 6 }), 4, 'a name that is none of the three');
});

test('slots check reads 0 when a railway seed came before the old total rows and the switch', () => {
  const s = setup();
  s.db.slotAdd({ name: 'railway', old: null, value: 2, source: 'first start' });
  s.db.slotAdd({ name: 'total', old: null, value: 6, source: 'first start' });
  s.db.slotAdd({ name: 'other-mac', old: null, value: 2, source: 'first start' });
  s.db.slotAdd({ name: 'total', old: 6, value: 7, source: 'command' });
  s.db.slotAdd({ name: 'production-mac', old: null, value: 3, source: 'first start' });
  s.db.slotAdd({ name: 'this-mac', old: null, value: 4, source: 'first start' });
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 3, railway: 2, 'this-mac': 4 }), 0);
  s.db.slotAdd({ name: 'other-mac', old: 2, value: 3, source: 'command' });
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 3, railway: 2, 'this-mac': 4 }), 1, 'an old row after the switch');
});

test('slots check --counts is a second name for --three-counts', () => {
  const s = setup(), bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const out = execFileSync('node', [bin, '--config', s.file, 'slots', 'check', '--counts'], { env: { ...process.env, OF_HOME: s.dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(out.trim(), '1');
});

// The live row history: railway seeded first, then old total and share rows, then the switch to the three counts.
const liveHistory = db => {
  const add = (name, old, value, source) => db.slotAdd({ name, old, value, source });
  add('total', null, 6, 'first start'); add('other-mac', null, 2, 'first start');
  add('railway', null, 3, 'first start');
  for (let i = 0; i < 11; i++) add(i % 2 ? 'other-mac' : 'total', i % 2 ? 2 + (i >> 1) : 6 + (i >> 1), i % 2 ? 3 + (i >> 1) : 7 + (i >> 1), 'command');
  add('production-mac', null, 3, 'first start'); add('this-mac', null, 4, 'first start');
};

test('three counts: the old total and share rows before the switch are history, not faults', () => {
  const s = setup();
  liveHistory(s.db);
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 3, railway: 3, 'this-mac': 4 }), 0);
});

test('three counts: an old total row after a production-mac row is one fault', () => {
  const s = setup();
  liveHistory(s.db);
  s.db.slotAdd({ name: 'total', old: 9, value: 10, source: 'command' });
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 3, railway: 3, 'this-mac': 4 }), 1);
});

test('three counts: a heat-cut this-mac still reads 0 (the stored counts are compared, not a cut value)', () => {
  const s = setup();
  liveHistory(s.db);
  const layout = { cap: 7, total: 5 }; // the lanes sum below the shared count: the layout total is lower than the stored sum
  const used = usedCounts(s.db, layout, { slots: 3 }, { cells: 3 });
  assert.deepEqual(used, { 'this-mac': 4, 'production-mac': 3, railway: 3 });
  assert.equal(checkThreeCounts(s.db, used), 0);
});

test('three counts: a used count that differs from the record by 1 is one fault', () => {
  const s = setup();
  liveHistory(s.db);
  assert.equal(checkThreeCounts(s.db, { 'production-mac': 3, railway: 3, 'this-mac': 5 }), 1);
});
