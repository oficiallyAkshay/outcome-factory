// An engine fault leaves one visible reason: an alarm row (a tick that throws, a config reload that fails, a snapshot that
// fails, a tick that never finishes) or a boot-failed file (a boot that fails), read by status and doctor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { serial, fault, healed, tickFinished, tickProgress, tickAge, watchTick, escalateAlarms, RECUR } from '../src/intake.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { watchConfig, droppedRepos } from '../src/config.mjs';
import { bootFailed, bootWorked, engineFaults } from '../src/setup.mjs';

const reasons = db => db.alarms().filter(a => a.key.startsWith('engine:')).map(a => a.key);

test('a tick that throws leaves one alarm that counts up, and the next finished tick clears it', () => {
  const db = open(':memory:');
  for (let i = 0; i < 3; i++) fault(db, 'tick', new Error('database is locked'));
  const [a] = db.alarms();
  assert.deepEqual([a.key, a.count, a.text], ['engine:tick', 3, 'tick: database is locked']);
  tickFinished(db);
  assert.deepEqual(reasons(db), []);
});

test('the serial wrapper hands a throwing tick to the fault record', async () => {
  const db = open(':memory:');
  await serial(e => fault(db, 'tick', e))(async () => { throw new Error('boom'); })();
  assert.deepEqual(reasons(db), ['engine:tick']);
});

test('the age of the last finished tick is kept, and a tick that has not finished for the limit raises the stalled alarm', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  assert.equal(tickAge(db), null);
  tickFinished(db);
  t += 5 * 60_000;
  assert.equal(tickAge(db), 5 * 60_000);
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), []);
  t += 6 * 60_000;
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), ['engine:stalled']);
  tickFinished(db);
  assert.deepEqual(reasons(db), []);
});

test('a process that was suspended (a sleeping Mac) is not a hung tick: the stalled clock restarts at the wake, and a real hang still raises the alarm', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const watch = {};
  tickFinished(db);
  for (let i = 0; i < 4; i++) { t += 30_000; watchTick(db, 10 * 60_000, watch); }
  t += 8 * 3600_000; // the Mac sleeps; the watch timer and the tick timer both fire at the wake
  watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), []);
  tickFinished(db);
  t += 30_000; watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), []);
  // a hang: the process runs, the watch fires every 30 s, and no tick finishes
  for (let i = 0; i < 19; i++) { t += 30_000; watchTick(db, 10 * 60_000, watch); }
  assert.deepEqual(reasons(db), []);
  t += 30_000; watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), ['engine:stalled']);
  // a wake that finds the tick still unfinished waits one limit from the wake before it alarms
  tickFinished(db);
  t += 8 * 3600_000; watchTick(db, 10 * 60_000, watch);
  for (let i = 0; i < 19; i++) { t += 30_000; watchTick(db, 10 * 60_000, watch); }
  assert.deepEqual(reasons(db), []);
  t += 60_000; watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), ['engine:stalled']);
});

test('an alarm that recovers 3 times in 24 hours files one fix ticket, raises nothing more while it is open, and counts again once it closes', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const tracker = local({ db });
  const fixes = () => db.tickets().filter(x => /recurring alarm/i.test(x.title ?? ''));
  const stallAndRecover = () => { t += 11 * 60_000; watchTick(db, 10 * 60_000); tickFinished(db); };
  tickFinished(db);
  assert.equal(RECUR.count, 3);
  for (let i = 0; i < RECUR.count - 1; i++) stallAndRecover();
  assert.deepEqual(await escalateAlarms(db, tracker), []);
  assert.equal(fixes().length, 0);
  stallAndRecover();
  const [id] = await escalateAlarms(db, tracker);
  const [fix] = fixes();
  assert.equal(fix.id, id);
  assert.match(fix.title, /engine:stalled/);
  assert.match(fix.body, /engine:stalled/);
  assert.match(fix.body, /3 times in 24 hours/);
  for (let i = 0; i < 5; i++) { stallAndRecover(); assert.deepEqual(await escalateAlarms(db, tracker), []); }
  assert.equal(fixes().length, 1);
  db.setIntent(id, 'closed');
  assert.deepEqual(await escalateAlarms(db, tracker), []); // the close resets the count: the recoveries before it do not count
  for (let i = 0; i < RECUR.count - 1; i++) stallAndRecover();
  assert.deepEqual(await escalateAlarms(db, tracker), []);
  stallAndRecover();
  assert.equal((await escalateAlarms(db, tracker)).length, 1);
  assert.equal(fixes().length, 2);
});

test('on a board with work streams a recurring alarm files under the named outcome, and files nothing without one', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const tracker = local({ db });
  const lanes = [{ id: 'code', key: 'repo', values: ['engine'], slots: 1, mode: 'live' }];
  tickFinished(db);
  for (let i = 0; i < RECUR.count; i++) { t += 11 * 60_000; watchTick(db, 10 * 60_000); tickFinished(db); }
  assert.deepEqual(await escalateAlarms(db, tracker, { lanes }), []);
  assert.equal(db.tickets().length, 0);
  assert.ok(db.alarms().some(a => /No fix ticket was filed/.test(a.text)));
  db.upsertTicket({ id: 'P', source: 'local', title: 'Engine faults', job: 'review', intent: 'open' });
  const [id] = await escalateAlarms(db, tracker, { lanes, into: { under: 'P', repo: 'engine' } });
  assert.equal(db.ticket(id).parent, 'P');
  assert.equal(db.alarms().some(a => /No fix ticket was filed/.test(a.text)), false);
});

test('recoveries spread wider than the window file nothing', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const tracker = local({ db });
  for (let i = 0; i < 6; i++) { fault(db, 'tick', new Error('boom')); tickFinished(db); t += 13 * 3600_000; assert.deepEqual(await escalateAlarms(db, tracker), []); }
  assert.equal(db.tickets().length, 0);
});

test('a config reload that fails is an alarm until a reload works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    const f = join(dir, 'outcome-factory.json');
    writeFileSync(f, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }] }));
    const db = open(':memory:');
    const w = watchConfig(f, () => {}, () => {}, { interval: 30, debounce: 20, grace: 0, settled: e => (e ? fault(db, 'config', e) : healed(db, 'config')) });
    const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 30)); return ok(); };
    writeFileSync(f, '{ not json');
    assert.ok(await until(() => reasons(db).includes('engine:config')), 'the failed reload left its reason');
    writeFileSync(f, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 2, mode: 'live' }] }));
    assert.ok(await until(() => !reasons(db).length), 'a good reload cleared it');
    w.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a reload refused for less than the grace raises no fault; one that lasts the grace does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    const f = join(dir, 'outcome-factory.json');
    const good = slots => JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots, mode: 'live' }] });
    writeFileSync(f, good(1));
    const db = open(':memory:');
    const w = watchConfig(f, () => {}, () => {}, { interval: 30, debounce: 20, grace: 400, settled: e => (e ? fault(db, 'config', e) : healed(db, 'config')) });
    const wait = ms => new Promise(r => setTimeout(r, ms));
    writeFileSync(f, '{ not json');
    await wait(150);
    assert.deepEqual(reasons(db), [], 'a refusal inside the grace is not yet a fault');
    writeFileSync(f, good(2));
    await wait(700);
    assert.deepEqual(reasons(db), [], 'a file mended inside the grace left no alarm');
    writeFileSync(f, '{ still not json');
    await wait(900);
    assert.deepEqual(reasons(db), ['engine:config'], 'a refusal that lasted the grace left its reason');
    w.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a reload that would leave open tickets with no repository is refused with a fault naming the repositories; the old config stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    const f = join(dir, 'outcome-factory.json');
    const repos = names => Object.fromEntries(names.map(n => [n, { path: `clones/${n}`, github: `owner/${n}` }]));
    const cfg = names => JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }], adapters: { repos: repos(names) } });
    writeFileSync(f, cfg(['engine', 'desk', 'janitor']));
    const db = open(':memory:');
    db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'desk', intent: 'open' });
    db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', repo: 'janitor', intent: 'open' });
    db.upsertTicket({ id: 'T-3', source: 'test', job: 'build', repo: 'janitor', intent: 'open' });
    db.upsertTicket({ id: 'T-4', source: 'test', job: 'build', repo: 'old', intent: 'closed' });
    assert.deepEqual(db.openRepos(), { desk: 1, janitor: 2 });
    let live = repos(['engine', 'desk', 'janitor']);
    const applied = [];
    const w = watchConfig(f, next => { applied.push(Object.keys(next.adapters.repos)); live = next.adapters.repos; }, () => {}, {
      interval: 30, debounce: 20, grace: 0, validate: next => droppedRepos(live, next.adapters?.repos, db.openRepos()),
      settled: e => (e ? fault(db, 'config', e) : healed(db, 'config')) });
    const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 30)); return ok(); };
    writeFileSync(f, cfg(['engine']));
    assert.ok(await until(() => reasons(db).includes('engine:config')), 'the refused reload left its reason');
    const [a] = db.alarms().filter(x => x.key === 'engine:config');
    assert.match(a.text, /desk \(1 open ticket\)/);
    assert.match(a.text, /janitor \(2 open tickets\)/);
    assert.deepEqual(applied, [], 'the engine kept the old repository list');
    writeFileSync(f, cfg(['engine', 'desk', 'janitor', 'new']));
    assert.ok(await until(() => !reasons(db).length), 'a reload that keeps them clears the fault');
    assert.deepEqual(applied, [['engine', 'desk', 'janitor', 'new']]);
    writeFileSync(f, cfg(['engine', 'desk', 'janitor']));
    assert.ok(await until(() => applied.length === 2), 'a repository with no open ticket may leave');
    w.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('status and doctor read a failed boot from the file beside the database, with the alarms; a boot that works removes it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    mkdirSync(join(dir, 'state'));
    const path = join(dir, 'state', 'work.db');
    const db = open(path);
    fault(db, 'snapshot', new Error('disk full'));
    db.close();
    bootFailed(path, new Error('runbooks refused: build/x names no step'));
    const faults = engineFaults(path);
    assert.equal(faults.length, 2);
    assert.match(faults[0], /boot failed .* runbooks refused/);
    assert.match(faults[1], /snapshot: disk full/);
    bootWorked(path);
    assert.equal(engineFaults(path).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('status and doctor list every live alarm, a tracker one once (tracker health shows it), and status says when the engine is paused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    const cfg = join(dir, 'outcome-factory.json');
    const db = open(join(dir, 'work.db'));
    db.alarm({ key: 'event:e1', text: 'event note failed 5 times and was dropped' });
    db.alarm({ key: 'disarm:r1:a', text: 'gave up disarming the merge' });
    db.alarm({ key: 'tracker:pull', text: 'the tracker pull failed 5 times in a row' });
    db.close();
    const listed = engineFaults(join(dir, 'work.db'));
    assert.deepEqual(listed.map(f => f.replace(/ \(x\d+\)$/, '')).sort(), ['event note failed 5 times and was dropped', 'gave up disarming the merge']);
    writeFileSync(cfg, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }], port: 47312, paused: true, db: 'work.db' }));
    const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'of.mjs');
    const out = spawnSync(process.execPath, ['--no-warnings', bin, 'status', '--config', cfg], { encoding: 'utf8', env: { ...process.env, OF_HOME: dir } }).stdout;
    assert.match(out, /paused/);
    assert.match(out, /fault: gave up disarming the merge/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an engine that fails to boot exits with its reason in the file, and status prints it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    mkdirSync(join(dir, 'runbooks'));
    const cfg = join(dir, 'outcome-factory.json');
    writeFileSync(cfg, JSON.stringify({ lanes: [{ id: 'main', catchAll: true, slots: 1, mode: 'live' }], port: 47311 }));
    writeFileSync(join(dir, 'runbooks', 'a.json'), JSON.stringify({ id: 'a', steps: [{ id: 'x', kind: 'code', run: 'nope' }] }));
    const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'of.mjs');
    const run = cmd => spawnSync(process.execPath, ['--no-warnings', bin, cmd, '--config', cfg], { encoding: 'utf8', env: { ...process.env, OF_HOME: dir } });
    assert.notEqual(run('serve').status, 0);
    const status = run('status');
    assert.match(status.stdout, /fault: boot failed .*runbooks refused[\s\S]*no code step: nope/);
    assert.match(status.stdout, /last tick finished never/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reading the engine faults never migrates or snapshots the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-faults-'));
  try {
    const path = join(dir, 'work.db');
    const db = open(path);
    fault(db, 'tick', new Error('late'));
    db.raw.exec(`UPDATE meta SET value='6' WHERE key='version'`);
    db.close();
    assert.match(engineFaults(path)[0], /tick: late/);
    const raw = new DatabaseSync(path, { readOnly: true });
    assert.equal(raw.prepare(`SELECT value FROM meta WHERE key='version'`).get().value, '6');
    raw.close();
    assert.equal(existsSync(`${path}.snapshots`), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database still at the v0.3.0 schema is no fault: the engine migrates it at its next start', async () => {
  const { v030 } = await import('./fixtures/v030-db.mjs');
  const path = join(mkdtempSync(join(tmpdir(), 'of-old-')), 'work.db');
  v030(path);
  assert.deepEqual(engineFaults(path), []);
});

test('a tick that takes longer than the limit but finishes each part is not stalled; one part that hangs is', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  for (let part = 0; part < 4; part++) { t += 8 * 60_000; tickProgress(db); watchTick(db, 10 * 60_000); }
  assert.deepEqual(reasons(db), []);
  t += 11 * 60_000; watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), ['engine:stalled']);
});
