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
import { serial, fault, healed, endingTick, tickFinished, tickProgress, tickAge, watchTick } from '../src/intake.mjs';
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
    db.alarm({ key: 'unserved:r1', text: 'gave up disarming the merge' });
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

test('a restarted engine is not a hung tick: the first beat of a new watch starts the clock at the start, and a real hang still raises the alarm', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  t += 3600_000; // the engine was down for an hour (an update, a restart): the stored tick mark is old
  const watch = {};
  watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), []);
  for (let i = 0; i < 19; i++) { t += 30_000; watchTick(db, 10 * 60_000, watch); }
  assert.deepEqual(reasons(db), []);
  t += 60_000; watchTick(db, 10 * 60_000, watch);
  assert.deepEqual(reasons(db), ['engine:stalled']);
});

test('each bounded call of the controller tick that ends moves the stalled clock, so many slow calls in one tick are not a hang', async () => {
  const { createController } = await import('../src/controller.mjs');
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  t += 9 * 60_000;
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, guard: async () => { t += 9 * 60_000; return { busy: false }; } });
  await c.tick();
  assert.ok(tickAge(db) < 60_000, `the clock moved at the end of the guard call, age ${tickAge(db)}`);
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), []);
});

test('an outbound call of the tracker turn that ends moves the stalled clock, and one made after the turn ended moves nothing', async () => {
  const { pullAndTick } = await import('../src/intake.mjs');
  const { http } = await import('../src/outbound.mjs');
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  let late, inside;
  const slow = async () => { t += 9 * 60_000; return { status: 200 }; };
  const ctl = { tick: async () => { await http({ call: 'x', target: 'y', fetch: slow }, 'http://x.invalid'); inside = tickAge(db); late = () => http({ call: 'x', target: 'y', fetch: slow }, 'http://x.invalid'); return 0; } };
  t += 9 * 60_000;
  await pullAndTick({ cfg: {}, db, adapters: {}, ctl });
  assert.ok(inside < 60_000, `the clock moved when the call ended, age ${inside}`);
  const at = Number(db.meta('tick'));
  await late();
  assert.equal(Number(db.meta('tick')), at, 'a call made after the turn ended moves nothing');
});

test('a tick that throws has ended: it restarts the stalled clock and leaves only its own tick fault', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  t += 9 * 60_000;
  await serial(e => fault(db, 'tick', e))(() => endingTick(db, async () => { throw new Error('boom'); }))();
  t += 2 * 60_000;
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), ['engine:tick']);
});

test('ticks that keep failing keep one standing tick alarm that counts up, with no recovery between them', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const pass = serial(e => fault(db, 'tick', e))(() => endingTick(db, async () => { throw new Error('boom'); }));
  for (let i = 0; i < 6; i++) { t += 1000; await pass(); }
  const a = db.alarms().find(x => x.key === 'engine:tick');
  assert.deepEqual([a.count, a.recovered_at], [6, null]);
});

test('a tick that ends while the database refuses the clock write still clears the stalled alarm and restarts the clock', () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  tickFinished(db);
  t += 11 * 60_000;
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), ['engine:stalled']);
  const meta = db.meta.bind(db);
  db.meta = (k, v) => { if (v !== undefined) throw new Error('database is locked'); return meta(k); };
  tickFinished(db);
  assert.deepEqual(reasons(db), [], 'the alarm clears though the write failed');
  t += 5 * 60_000;
  watchTick(db, 10 * 60_000);
  assert.deepEqual(reasons(db), [], 'the clock restarted at the tick end, not at the old mark');
});
