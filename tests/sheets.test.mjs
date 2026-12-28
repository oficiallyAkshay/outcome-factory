// The sheets of the machines: a fake job runner sends them, the engine stores, maps and checks them, and counts the machines that sent none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { open } from '../src/db.mjs';
import { jobSheet } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { askSheets, sheetFor, checkSheets, repoKeysAlarm, ENGINE, OTHER, RAILWAY, NO_FRESH, FRESH_MS, cellName, fromRunner } from '../src/sheets.mjs';

const HOUR = FRESH_MS;
const clock = { t: 1_800_000_000_000 };
const mk = () => open(':memory:', { now: () => clock.t });
const far = { cmd: ['runner'], slots: 2, repos: ['alpha', 'beta'], timeoutMin: 90, home: 'alpha' };
const ctx = (over = {}) => ({ far, repoKeys: ['alpha', 'beta', 'gamma'], repoNames: { alpha: ['alpha', 'alpha-repo'], beta: ['beta'] }, version: '1.2.3', runner: 'runner 9', cells: [], runnerRepos: async () => null, ...over });
const good = (over = {}) => ({ os: 'linux', repos: ['alpha-repo', 'beta', 'unmapped'], minutes: 120, browser: false, board: true, rewrite: false, vault: false, build: 'r1', ...over });
const answer = body => async () => ({ code: 0, out: `${JSON.stringify(body)}\n` });
const cell = (db, id, state = 'up') => db.kv(`${CELL}${id}`, JSON.stringify({ id, state, url: `https://${id}.example.test` }));

test('the sheet of the other Mac and of a cell is stored, names map to keys, a wrong field is refused whole with one alarm', async () => {
  const db = mk(); cell(db, 'c1');
  const c = ctx({ cells: [{ id: 'c1', state: 'up', url: 'https://c1.example.test' }] });
  const hosts = [];
  await askSheets(db, c, async host => { hosts.push(host); return answer(good({ os: host ? 'linux' : 'mac' }))(); });
  assert.deepEqual(hosts.map(String).sort(), ['https://c1.example.test', 'undefined']);
  const other = sheetFor(db, OTHER, c), c1 = sheetFor(db, cellName('c1'), c);
  assert.equal(other.sent, true);
  assert.deepEqual(other.sheet.repos, ['alpha', 'beta', 'none'], 'the unmapped name is left out, none is added for the other Mac');
  assert.equal(other.sheet.minutes, 90, 'minutes stay at timeoutMin or less');
  assert.deepEqual(c1.sheet.repos, ['alpha', 'beta'], 'a cell never gets none');
  assert.equal(sheetFor(db, ENGINE, c).sheet.os === 'mac' || sheetFor(db, ENGINE, c).sheet.os === 'linux', true);
  assert.deepEqual(sheetFor(db, ENGINE, c).sheet.repos, ['alpha', 'beta', 'gamma', 'none']);
  // the same hash moves the time, a new hash adds a row
  const rows = () => db.sheetRows().filter(r => r.machine === OTHER).length;
  clock.t += 1000; await askSheets(db, c, answer(good({ os: 'mac' }))); assert.equal(rows(), 1);
  clock.t += 1000; await askSheets(db, c, answer(good({ os: 'mac', browser: true }))); assert.equal(rows(), 2);
  // a wrong field: refused whole, one alarm, the last good sheet stays
  for (let i = 0; i < 2; i++) await askSheets(db, c, answer(good({ os: 'mac', vault: 'yes' })));
  const alarm = db.alarms().filter(a => a.key === 'sheet:other Mac');
  assert.equal(alarm.length, 1);
  assert.match(alarm[0].text, /"vault"/);
  assert.equal(sheetFor(db, OTHER, c).sheet.browser, true);
});

test('a runner that does not know sheet gets a composed sheet marked as not sent; after one sent sheet it never gets one again', async () => {
  const db = mk(), c = ctx({ runnerNames: ['alpha'] });
  await askSheets(db, c, async () => ({ code: 2, out: '' }));
  const first = sheetFor(db, OTHER, c);
  assert.equal(first.sent, false);
  assert.deepEqual(first.sheet, { os: 'mac', repos: ['alpha', 'none'], minutes: 90, browser: false, board: false, rewrite: false, vault: false, build: 'runner 9' });
  assert.equal(sheetFor(db, cellName('x'), c).sheet.os, 'linux');
  assert.equal(db.sheetRows().find(r => r.machine === OTHER).sent, false);
  await askSheets(db, c, answer(good({ os: 'mac' })));
  assert.equal(sheetFor(db, OTHER, c).sent, true);
  clock.t += HOUR + 1000;
  assert.deepEqual(sheetFor(db, OTHER, c), { ok: false, why: NO_FRESH });
  await askSheets(db, c, async () => ({ code: 2, out: '' }));
  assert.equal(db.sheetRows().filter(r => r.machine === OTHER && !r.sent).length, 1, 'no new composed sheet is stored');
  assert.equal(sheetFor(db, OTHER, c).ok, false);
});

test('a Railway slot with no running cell reads the newest cell sheet whatever its age', async () => {
  const db = mk(); cell(db, 'c1');
  const c = ctx({ cells: [{ id: 'c1', state: 'up', url: 'https://c1.example.test' }] });
  assert.equal(sheetFor(db, RAILWAY, c).sent, false, 'no cell sent one: composed');
  await askSheets(db, c, async host => (host ? answer(good({ browser: true }))() : { code: 2, out: '' }));
  clock.t += 5 * HOUR;
  assert.equal(sheetFor(db, cellName('c1'), c).why, NO_FRESH);
  const r = sheetFor(db, RAILWAY, c);
  assert.equal(r.ok, true); assert.equal(r.sent, true); assert.equal(r.sheet.browser, true);
});

test('slots check --sheets counts a cell that is up and never sent a sheet', async () => {
  const db = mk();
  db.slotAdd({ name: 'this-mac', old: null, value: 3, source: 'first start' });
  db.slotAdd({ name: 'production-mac', old: null, value: 1, source: 'first start' });
  cell(db, 'c1'); cell(db, 'c2', 'starting');
  assert.equal(checkSheets(db), 3, 'the engine Mac has not written one, the other Mac and the cell sent none');
  const c = ctx({ cells: [{ id: 'c1', state: 'up', url: 'https://c1.example.test' }] });
  await askSheets(db, c, async host => (host ? { code: 2, out: '' } : answer(good())()));
  assert.equal(checkSheets(db), 1, 'a composed sheet does not count as sent');
  await askSheets(db, c, async () => answer(good())());
  assert.equal(checkSheets(db), 0);
  clock.t += HOUR + 1;
  assert.equal(checkSheets(db), 3);
  db.slotAdd({ name: 'production-mac', old: 1, value: 0, source: 'command' });
  assert.equal(checkSheets(db), 2, 'the other Mac is not expected at a count of 0');
  assert.equal(checkSheets(open(':memory:')), 2 + 0, 'no counts: 1 for the unreadable counts, 1 for the engine Mac with no sheet');
});

test('a remoteSlots key that names no repository raises one alarm; the job runner verb passes --host', async () => {
  const db = mk();
  assert.deepEqual(repoKeysAlarm(db, { repos: ['alpha', 'nope'] }, ['alpha']), ['nope']);
  repoKeysAlarm(db, { repos: ['alpha', 'nope'] }, ['alpha']);
  assert.equal(db.alarms().filter(a => a.key === 'sheet:repos').length, 1);
  repoKeysAlarm(db, { repos: ['alpha'] }, ['alpha']);
  assert.equal(db.alarms().filter(a => a.key === 'sheet:repos').length, 0);
  const seen = [];
  const spawner = (cmd, args) => { seen.push([cmd, ...args]); const c = new EventEmitter(); c.stdout = new EventEmitter(); setImmediate(() => { c.stdout.emit('data', '{}\n'); c.emit('close', 0); }); return c; };
  const a = await jobSheet({ cmd: ['runner', '--x'], host: 'https://h.example.test', spawner });
  assert.deepEqual(seen[0], ['runner', '--x', 'sheet', '--host', 'https://h.example.test']);
  assert.equal(a.code, 0);
});


test('a new remoteSlots key that names no repository is refused when settings are saved; a key the file already held is not', async () => {
  const { refuseRepoKeys } = await import('../src/config.mjs');
  const was = { adapters: { repos: { alpha: {} }, agent: { remoteSlots: { repos: ['alpha', 'old'] } } } };
  assert.doesNotThrow(() => refuseRepoKeys(was, was));
  const next = { adapters: { ...was.adapters, agent: { remoteSlots: { repos: ['alpha', 'old', 'nope'] } } } };
  assert.throws(() => refuseRepoKeys(next, was), /nope/);
});

test('a cell that turns up gets a sent sheet from its own runner, even when the runner leaves its build empty', async () => {
  const db = mk(), c = ctx({ cells: [{ id: 'c9', state: 'up', url: 'https://c9.example.test', ref: 'abc123', checkedAt: clock.t }] });
  await askSheets(db, c, async host => answer(good({ build: '' }))());
  const row = db.sheetRows().find(r => r.machine === cellName('c9'));
  assert.equal(row.sent, true);
  assert.equal(JSON.parse(row.body).build, 'abc123');
  assert.equal(db.alarms().filter(a => a.key === 'sheet:cell:c9').length, 0);
});

test('a cell record that is not running is not counted as up and is not expected to send', async () => {
  const db = mk();
  db.kv(`${CELL}old`, JSON.stringify({ id: 'old', state: 'up', url: 'https://old.example.test', checkedAt: clock.t - 2 * HOUR }));
  db.kv(`${CELL}live`, JSON.stringify({ id: 'live', state: 'up', url: 'https://live.example.test', checkedAt: clock.t }));
  db.slotCount?.('this-mac');
  const asked = [];
  await askSheets(db, ctx({ cells: [JSON.parse(db.kv(`${CELL}old`)), JSON.parse(db.kv(`${CELL}live`))] }), async host => { asked.push(host); return answer(good())(); });
  assert.ok(!asked.includes('https://old.example.test'));
  assert.ok(asked.includes('https://live.example.test'));
  const { upCells } = await import('../src/sheets.mjs');
  assert.deepEqual(upCells(db).map(x => x.id), ['live']);
});

test('a refused cell sheet raises one alarm that names the field', async () => {
  const db = mk(), c = ctx({ cells: [{ id: 'c7', state: 'up', url: 'https://c7.example.test', checkedAt: clock.t }] });
  for (let i = 0; i < 2; i++) await askSheets(db, c, answer(good({ vault: 'yes' })));
  const a = db.alarms().filter(x => x.key === 'sheet:cell:c7');
  assert.equal(a.length, 1);
  assert.match(a[0].text, /"vault"/);
});

test('a machine that is up and whose sheet has not changed has a sent sheet under 30 minutes old: the engine Mac, the other Mac and a cell', async () => {
  const db = mk(), c = ctx({ cells: [{ id: 'c9', state: 'up', url: 'https://c9.example.test' }] });
  cell(db, 'c9'); db.slotCount && db.slotCount('production-mac');
  const ask = answer(good({ os: 'mac' })), ages = () => Object.fromEntries(db.sheetRows().filter(r => r.sent).map(r => [r.machine, clock.t - r.at]));
  await askSheets(db, c, ask);
  for (let i = 0; i < 6; i++) { clock.t += 600_000; await askSheets(db, c, ask); } // every 10 minutes for an hour, the sheet never changes
  const a = ages();
  for (const m of [ENGINE, OTHER, cellName('c9')]) assert.ok(a[m] !== undefined && a[m] <= 1_800_000, `${m} sent within 30 minutes`);
});

test('an ask that hangs is let go: the engine sheet and the next ask are not held', async () => {
  const db = mk(), c = ctx({ limitMs: 20, runnerRepos: () => new Promise(() => {}) });
  const before = clock.t; clock.t += 5000;
  await askSheets(db, c, async () => ({ code: 2, out: '' })); // composed path waits on runnerRepos forever
  assert.equal(db.sheetRows().find(r => r.machine === ENGINE).at, before + 5000);
});

test('a sheet the machine did not send, an empty sheet and an unknown word are not recorded as sent', async () => {
  const db = mk(), c = ctx();
  await askSheets(db, c, async () => ({ code: 2, out: '' }));
  await askSheets(db, c, answer(good({ build: '' })));
  await askSheets(db, c, answer(good({ os: 'beos' })));
  await askSheets(db, c, answer({}));
  assert.equal(db.sheetRows().filter(r => r.machine === OTHER && r.sent).length, 0);
  assert.equal(checkSheets(db) >= 0, true);
});

test('a sheet name that remoteSlots.repos leaves out raises no alarm and clears an old one', async () => {
  const db = mk(), c = ctx();
  db.alarm({ key: 'sheet-names:other Mac', text: 'old' });
  for (let i = 0; i < 2; i++) await askSheets(db, c, answer(good({ os: 'mac', repos: ['alpha-repo', 'gamma'] })));
  assert.equal(db.alarms().filter(a => a.key === 'sheet-names:other Mac').length, 0);
  assert.deepEqual(JSON.parse(db.sheetRows().find(r => r.machine === 'other Mac' && r.sent).body).repos.includes('gamma'), false);
});

test('an old sheet-names alarm of a machine that is gone is cleared at the next ask', async () => {
  const db = mk(), c = ctx();
  db.alarm({ key: 'sheet-names:cell:gone-for-good', text: 'old' });
  await askSheets(db, c, answer(good({ os: 'mac', repos: ['alpha-repo'] })));
  assert.equal(db.alarms().filter(a => a.key.startsWith('sheet-names:') && a.count > 0).length, 0);
});

test('sweeping old sheet-names alarms records no recovery, so the alarm pass files no fix ticket for them', async () => {
  const db = mk(), c = ctx();
  for (let i = 0; i < 5; i++) db.alarm({ key: `sheet-names:cell:old-${i}`, text: 'old' });
  await askSheets(db, c, answer(good({ os: 'mac', repos: ['alpha-repo'] })));
  const rows = db.alarmRows().filter(r => r.key.startsWith('sheet-names:'));
  const recovered = rows.reduce((n, r) => n + JSON.parse(r.recovered_at ?? '[]').length, 0);
  assert.equal(recovered, 0);
});

test('the other Mac keeps the no time limit it sent only when the settings set none', () => {
  const body = good({ os: 'mac', repos: ['alpha'], minutes: null });
  assert.equal(fromRunner(body, OTHER, ctx()).minutes, 90, 'a limit in the settings still caps it');
  assert.equal(fromRunner(body, OTHER, ctx({ far: { ...far, noLimit: true } })).minutes, null);
  assert.equal(fromRunner(good({ minutes: 200 }), OTHER, ctx({ far: { ...far, noLimit: true } })).minutes, 90, 'a number is still capped');
});

test('a sheet from an older build is stale, and a current sheet with a missing thing names it in lacks', async () => {
  const { open } = await import('../src/db.mjs');
  const { sheetFor, staleBuild, MIN_BUILD, OTHER, hashOf } = await import('../src/sheets.mjs');
  const { lackedBySheet } = await import('../src/needs.mjs');
  const db = open(':memory:', { now: () => 1_800_000_000_000 });
  const put = body => db.sheetPut({ machine: OTHER, hash: hashOf(body), body: JSON.stringify(body), sent: true });
  const base = { os: 'mac', repos: ['alpha'], minutes: 120, browser: false, board: true, rewrite: false, vault: false };
  put({ ...base, build: 'dev' });
  const old = sheetFor(db, OTHER, {});
  assert.equal(old.ok, false);
  assert.equal(old.stale, true);
  assert.match(old.why, /^stale sheet: build dev is older than cell-/);
  const current = { ...base, build: MIN_BUILD, engine: true, app: false, lacks: { 'desktop-app': 'Outcome Factory.app is not in /Applications' } };
  db.sheetPut({ machine: OTHER, hash: hashOf(current), body: JSON.stringify(current), sent: true });
  const got = sheetFor(db, OTHER, {});
  assert.equal(got.ok, true);
  assert.ok(lackedBySheet(got.sheet).some(l => l.name === 'desktop-app' && /not in \/Applications/.test(l.why)));
  assert.equal(staleBuild('cell-0.0.1'), true);
  assert.equal(staleBuild('0123abc'), false);
});

test('a ticket card says the sheet is stale when the newest sheet is from an older build', async () => {
  const { mayHost } = await import('../src/may-host.mjs');
  const db = open(':memory:', { now: () => 1_800_000_000_000 });
  const body = { os: 'mac', repos: ['alpha'], minutes: 120, browser: false, board: false, rewrite: false, vault: false, build: 'dev' };
  db.sheetPut({ machine: OTHER, hash: 'h', body: JSON.stringify(body), sent: true });
  const far = { cmd: ['r'], slots: 1, repos: ['alpha'], timeoutMin: 90, has: { here: [], other: [], cells: [] } };
  const got = mayHost(db, OTHER, { id: 'T-1#1', ticket: 'T-1', step: 'make', needs: ['signed-in-browser'], inputs: 'x' }, { remote: far, sheet: { far } });
  assert.equal(got.ok, false);
  assert.match(got.reason, /stale sheet: build dev is older than cell-/);
});
