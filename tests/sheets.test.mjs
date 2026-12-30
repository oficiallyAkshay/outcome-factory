// The sheets of the machines: a fake job runner sends them, the engine stores, maps and checks them, and counts the machines that sent none.
import { sheetNames } from '../src/needs.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { open } from '../src/db.mjs';
import { jobSheet, remoteOf } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { MIN_BUILD, askSheets, sheetFor, checkSheets, repoKeysAlarm, ENGINE, OTHER, RAILWAY, NO_FRESH, FRESH_MS, cellName, fromRunner, ASK_NOW, ENGINE_DROP, DROP_AGAIN_MS } from '../src/sheets.mjs';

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

test('the other Mac keeps the no time limit it sent, whatever timeoutMin the settings hold', () => {
  const body = good({ os: 'mac', repos: ['alpha'], minutes: null });
  assert.equal(fromRunner(body, OTHER, ctx()).minutes, null, 'a limit in the settings does not turn the machine\'s null into a number');
  assert.equal(fromRunner(body, OTHER, ctx({ far: { ...far, noLimit: true } })).minutes, null);
  assert.equal(fromRunner(good({ minutes: 200 }), OTHER, ctx({ far: { ...far, noLimit: true } })).minutes, 90, 'a number is still capped');
  assert.ok(sheetNames(fromRunner(body, OTHER, ctx({ far: { ...far, noLimit: true } }))).includes('long-run'), 'no limit gives the long-run need');
  assert.ok(sheetNames(fromRunner(body, OTHER, ctx())).includes('long-run'), 'the machine says it has no limit');
});

test('a sheet from an older build is stale, and a current sheet with a missing thing names it in lacks', async () => {
  const { open } = await import('../src/db.mjs');
  const { sheetFor, staleBuild, MIN_BUILD, OTHER, hashOf } = await import('../src/sheets.mjs');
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
  assert.match(got.sheet.lacks['desktop-app'], /not in \/Applications/);
  assert.equal(staleBuild('cell-0.0.1'), true);
  assert.equal(staleBuild('0123abc'), false);
});

test('the sheet alarm of a cell that is no longer up is cleared on the next pass; the alarm of a cell that is up stays', async () => {
  const db = mk();
  const upCell = { id: 'c8', state: 'up', url: 'https://c8.example.test', checkedAt: clock.t };
  const downCell = { id: 'c9', state: 'up', url: 'https://c9.example.test', checkedAt: clock.t };
  await askSheets(db, ctx({ cells: [upCell, downCell] }), answer(good({ vault: 'yes' })));
  const open = () => db.alarms().filter(x => x.key.startsWith('sheet:cell:')).map(x => x.key).sort();
  assert.deepEqual(open(), ['sheet:cell:c8', 'sheet:cell:c9']);
  await askSheets(db, ctx({ cells: [upCell, { ...downCell, state: 'stopped' }] }), async () => ({ code: 2, out: '' }));
  assert.deepEqual(open(), ['sheet:cell:c8']);
});

test('a stale sheet of the other Mac sends one update job; a job that cannot run, or a Mac still stale after it, files one hand step naming the commands and the lacks', async () => {
  const stale = { ...good({ os: 'mac', build: 'dev' }), lacks: { engine: 'no address', app: 'not installed' } };
  // 1. the update job is sent once per ask, and the sheet is asked again
  let db = mk(); const jobs = [];
  await askSheets(db, ctx({ update: async p => { jobs.push(p); } }), answer(stale));
  assert.equal(jobs.length, 1);
  assert.match(jobs[0], /mac\.mjs update --root/);
  assert.equal(db.alarms().filter(a => a.key === 'sheet-update:other Mac').length, 0);
  assert.notEqual(db.kv('sheets:ask'), null, 'the sheet is asked again');
  // 2. no way to send the job: one hand step with the commands and each thing it lacks
  db = mk();
  await askSheets(db, ctx(), answer(stale));
  await askSheets(db, ctx(), answer(stale));
  const hand = db.alarms().filter(a => a.key === 'sheet-update:other Mac');
  assert.equal(hand.length, 1);
  assert.match(hand[0].text, /Set up a Mac with the five things/);
  assert.match(hand[0].text, /node cell\/mac\.mjs update --root/);
  assert.match(hand[0].text, /engine/); assert.match(hand[0].text, /app/);
  // 3. the job was sent, the next ask still stale: hand step; a current sheet clears it
  db = mk(); let n = 0;
  const c3 = ctx({ update: async () => { n++; } });
  await askSheets(db, c3, answer(stale));
  clock.t += 700_000;
  await askSheets(db, c3, answer(stale));
  assert.equal(n, 1);
  assert.equal(db.alarms().filter(a => a.key === 'sheet-update:other Mac').length, 1);
  await askSheets(db, c3, answer(good({ os: 'mac', build: `cell-${MIN_BUILD.slice(5)}` })));
  assert.equal(db.alarms().filter(a => a.key === 'sheet-update:other Mac').length, 0);
});

test('the settings read as they are written: a null minutes of the other Mac stays null with or without timeoutMin; a number is capped', () => {
  const body = good({ os: 'mac', repos: ['alpha'], minutes: null });
  const set = r => remoteOf({ cmd: ['runner'], slots: 1, repos: ['alpha'], ...r });
  assert.equal(fromRunner(body, OTHER, ctx({ far: set({ timeoutMin: null }) })).minutes, null, 'null timeoutMin: no limit kept');
  assert.equal(fromRunner(body, OTHER, ctx({ far: set({}) })).minutes, null, 'no timeoutMin: the null still stands');
  assert.equal(fromRunner(good({ minutes: 200 }), OTHER, ctx({ far: set({}) })).minutes, 120, 'a number is capped at 120');
  assert.equal(fromRunner(good({ minutes: 200 }), OTHER, ctx({ far: set({ timeoutMin: 60 }) })).minutes, 60, 'a number is capped to timeoutMin');
});

test('an update job that did not help is sent again an hour later, with the one hand step kept until the sheet is current', async () => {
  const { askSheets, handKey, UPDATE_AGAIN_MS } = await import('../src/sheets.mjs');
  const db = mk(), jobs = [], c = ctx({ update: async p => { jobs.push(p); } }), stale = answer(good({ os: 'mac', build: 'dev' })), hand = () => db.alarms().filter(a => a.key === handKey).length;
  await askSheets(db, c, stale);
  clock.t += 700_000;
  await askSheets(db, c, stale);
  assert.deepEqual([jobs.length, hand()], [1, 1]);
  assert.match(jobs[0], /main branch of https:\/\/github\.com\/[^/]+\/outcome-factory(\.git)? \(not of the repository you start in\)/);
  clock.t += UPDATE_AGAIN_MS;
  await askSheets(db, c, stale);
  assert.deepEqual([jobs.length, hand()], [2, 1]);
  await askSheets(db, c, stale);
  assert.equal(jobs.length, 2);
  await askSheets(db, c, answer(good({ os: 'mac' })));
  assert.equal(hand(), 0);
});

test('the wait before another update job grows with each job that did not take', async () => {
  const { askSheets, UPDATE_AGAIN_MS, updateWait } = await import('../src/sheets.mjs');
  const db = mk(), jobs = [], c = ctx({ update: async p => { jobs.push(p); } }), stale = answer(good({ os: 'mac', build: 'dev' }));
  await askSheets(db, c, stale);
  clock.t += UPDATE_AGAIN_MS; await askSheets(db, c, stale);
  assert.equal(jobs.length, 2);
  clock.t += UPDATE_AGAIN_MS; await askSheets(db, c, stale);
  assert.equal(jobs.length, 2, 'the second wait is longer than the first');
  clock.t += UPDATE_AGAIN_MS; await askSheets(db, c, stale);
  assert.equal(jobs.length, 3);
  assert.equal(updateWait(1) < updateWait(2) && updateWait(2) < updateWait(3), true);
  assert.equal(updateWait(40), 24 * UPDATE_AGAIN_MS, 'the wait stops at a day');
});

test('an update job is sent at once when the build the engine needs has changed since the last job', async () => {
  const { askSheets, UPDATE_SENT } = await import('../src/sheets.mjs');
  const db = mk(), jobs = [], c = ctx({ update: async p => { jobs.push(p); } }), stale = answer(good({ os: 'mac', build: 'dev' }));
  await askSheets(db, c, stale);
  clock.t += 700_000;
  await askSheets(db, c, stale);
  assert.equal(jobs.length, 1, 'same build needed: still waiting');
  db.kv(UPDATE_SENT, JSON.stringify({ ...JSON.parse(db.kv(UPDATE_SENT)), need: 'cell-0.0.1' }));
  await askSheets(db, c, stale);
  assert.equal(jobs.length, 2, 'a newer build is needed: sent at once');
  assert.equal(JSON.parse(db.kv(UPDATE_SENT)).n, 1, 'the count starts again');
});

test('the alarm holds the end of the last update job answer', async () => {
  const { askSheets, handKey, UPDATE_AGAIN_MS } = await import('../src/sheets.mjs');
  const db = mk(), c = ctx({ update: async () => `clone ok\n${'x'.repeat(400)}\nno --root folder found` }), stale = answer(good({ os: 'mac', build: 'dev' }));
  await askSheets(db, c, stale);
  clock.t += 700_000; await askSheets(db, c, stale);
  const text = () => db.alarms().find(a => a.key === handKey)?.text ?? '';
  assert.match(text(), /the last job answered: .*no --root folder found/s);
  assert.doesNotMatch(text(), /clone ok/, 'only the end is kept');
});

test('a current sheet clears the alarm and the record of the jobs', async () => {
  const { askSheets, handKey, UPDATE_SENT } = await import('../src/sheets.mjs');
  const db = mk(), c = ctx({ update: async () => 'did nothing' }), stale = answer(good({ os: 'mac', build: 'dev' }));
  await askSheets(db, c, stale);
  clock.t += 700_000; await askSheets(db, c, stale);
  assert.notEqual(db.kv(UPDATE_SENT), null);
  assert.equal(db.alarms().filter(a => a.key === handKey).length, 1);
  await askSheets(db, c, answer(good({ os: 'mac' })));
  assert.equal(db.kv(UPDATE_SENT) ?? null, null);
  assert.equal(db.alarms().filter(a => a.key === handKey).length, 0);
});

const mac = (over = {}) => answer(good({ os: 'mac', ...over }));
const dropped = (why = 'answered 503') => mac({ engine: false, lacks: { engine: why, 'long-run': 'sleep is not disabled' } });

test('an engine that did not answer the other Mac is no lack of it after a good sheet, and is asked for again soon', async () => {
  for (const why of ['answered 503', 'The operation was aborted due to timeout']) {
    const db = mk(), c = ctx();
    await askSheets(db, c, mac({ engine: true }));
    assert.equal(db.kv(ASK_NOW) ?? null, null);
    clock.t += 1000;
    await askSheets(db, c, dropped(why));
    const { sheet } = sheetFor(db, OTHER, c);
    assert.equal(sheet.engine, true, why);
    assert.deepEqual(sheet.lacks, { 'long-run': 'sleep is not disabled' });
    assert.equal(Number(db.kv(ASK_NOW)), clock.t + DROP_AGAIN_MS);
  }
});

test('a dropped engine call with no earlier good sheet is stored as sent, and the ask is still set', async () => {
  const db = mk(), c = ctx();
  await askSheets(db, c, dropped());
  const r = sheetFor(db, OTHER, c);
  assert.equal(r.sent, true);
  assert.equal(r.sheet.engine, false);
  assert.equal(r.sheet.lacks.engine, 'answered 503');
  assert.equal(Number(db.kv(ASK_NOW)), clock.t + DROP_AGAIN_MS);
});

test('a lack of the engine for another reason is stored at once, and a good answer or such a lack ends the drops', async () => {
  const db = mk(), c = ctx();
  await askSheets(db, c, mac({ engine: true }));
  await askSheets(db, c, dropped());
  assert.notEqual(db.kv(ENGINE_DROP) ?? null, null);
  db.kvDelete(ASK_NOW);
  await askSheets(db, c, dropped('no engine address is set'));
  assert.equal(sheetFor(db, OTHER, c).sheet.engine, false);
  assert.equal(sheetFor(db, OTHER, c).sheet.lacks.engine, 'no engine address is set');
  assert.equal(db.kv(ENGINE_DROP) ?? null, null);
  assert.equal(db.kv(ASK_NOW) ?? null, null);
  await askSheets(db, c, mac({ engine: true }));
  await askSheets(db, c, dropped());
  await askSheets(db, c, mac({ engine: true }));
  assert.equal(db.kv(ENGINE_DROP) ?? null, null);
});

test('drops in a row for longer than a sheet counts are stored as a lack', async () => {
  const db = mk(), c = ctx();
  await askSheets(db, c, mac({ engine: true }));
  await askSheets(db, c, dropped());
  clock.t += HOUR;
  await askSheets(db, c, dropped());
  assert.equal(sheetFor(db, OTHER, c).sheet.engine, true);
  clock.t += 1;
  await askSheets(db, c, dropped());
  assert.equal(sheetFor(db, OTHER, c).sheet.engine, false);
  assert.equal(sheetFor(db, OTHER, c).sheet.lacks.engine, 'answered 503');
});

test('the sheet of a cell that could not reach the engine is stored as sent', async () => {
  const db = mk(); cell(db, 'c1');
  const c = ctx({ cells: [{ id: 'c1', state: 'up', url: 'https://c1.example.test' }] });
  const ok = mac({ engine: true }), down = answer(good({ engine: false, lacks: { engine: 'answered 503' } }));
  await askSheets(db, c, async () => ok());
  await askSheets(db, c, async host => (host ? down() : ok()));
  const { sheet } = sheetFor(db, cellName('c1'), c);
  assert.equal(sheet.engine, false);
  assert.equal(sheet.lacks.engine, 'answered 503');
  assert.equal(db.kv(ASK_NOW) ?? null, null);
  assert.equal(db.kv(ENGINE_DROP) ?? null, null);
});
