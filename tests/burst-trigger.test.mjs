// A burst (adapters.agent.burst, src/burst.mjs): open from the engine's first tick until endsAt, with no run count; the owner's
// stop holds it closed until the owner starts it again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { burstOf, burstTick, burstDone, burstStopped, openBurst, closeBurst, stopBurst, startBurst, cellStarted, SLOT } from '../src/burst.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function rig(settings = {}) {
  let t = 1e12, n = 0;
  const db = open(':memory:', { now: () => t });
  const burst = burstOf(settings, t);
  // One run that ends: cell (the burst cell it took, or none), its end state and its job.
  const end = ({ cell = null, state = 'done', job = 'build' } = {}) => {
    const id = `T-${++n}`, run = `${id}#1`;
    db.upsertTicket({ id, source: 'test', job, repo: 'priv' });
    assert.ok(db.startRun({ id: run, ticket: id, job, lane: 'x', owner: 'me' }));
    if (cell) db.kv(`${SLOT}${run}`, cell);
    t += 1000;
    assert.ok(db.moveRun(run, ['running'], state));
    t += 1000;
    return burstTick(db, burst);
  };
  // The burst-opened events raised so far, found by key from each burst row (eventsOf lists only the events a proof waits for).
  const opened = () => db.kvKeys('burst:row:').map(k => db.event(`engine:burst-opened:${k.slice('burst:row:'.length)}`)).filter(Boolean);
  return { db, burst, end, opened, at: v => { t = v; }, now: () => t };
}

test('with a burst block and no finished run, the first tick opens one burst', () => {
  const r = rig();
  const b = burstTick(r.db, r.burst);
  assert.deepEqual({ state: b.state, cells: b.cells, running: b.running }, { state: 'starting', cells: 4, running: 0 });
  assert.equal(typeof b.openedAt, 'number');
  assert.equal(r.db.runsEndedAfter(0, 0, 10).length, 0, 'no run has ended');
  assert.equal(r.opened().length, 1, 'the event burst-opened is raised once');
  assert.equal(r.opened()[0].payload.cells, 4);
  // Runs that end, well or not, open no second burst and close nothing.
  for (const how of [{}, { state: 'failed' }, { cell: 'svc-1' }, { job: 'filing' }, {}]) assert.equal(r.end(how).id, b.id);
  assert.equal(r.opened().length, 1);
  // An `after` left in a block from an earlier version is not read.
  assert.equal('after' in burstOf({ after: 5 }, r.now()), false);
});

test('a time with no cell does not close the burst', () => {
  const r = rig({ idleMinutes: 20 });
  const b = burstTick(r.db, r.burst);
  r.at(b.openedAt + 20 * 60_000);
  assert.equal(burstTick(r.db, r.burst).id, b.id, 'idleMinutes with no cell: still open');
  r.at(b.openedAt + 48 * 3_600_000);
  assert.equal(burstTick(r.db, r.burst).id, b.id, 'two days on: still the same burst');
  assert.equal(r.db.alarms().length, 0);
  // An alarm that an earlier version left for a burst with no cell goes when a cell starts.
  r.db.alarm({ key: 'burst:no-cell', text: 'The burst closed: no cell started in 20 minutes' });
  cellStarted(r.db);
  assert.equal(openBurst(r.db).state, 'open');
  assert.equal(r.db.alarms().length, 0);
});

test('no count of runs is kept: only the runs that ended done on a burst cell are read, and the rows of the old count go', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  r.db.kv('burst:streak', 4);
  r.db.kv('burst:far:X-1#1', 1);
  for (const how of [{}, { state: 'failed' }, { cell: 'svc-1' }, { cell: 'svc-1', state: 'failed' }, { cell: 'svc-2' }]) r.end(how);
  assert.deepEqual(burstDone(r.db), { count: 2, last: ['T-3#1', 'T-5#1'] });
  assert.deepEqual(r.db.kvKeys('burst:streak'), []);
  assert.deepEqual(r.db.kvKeys('burst:far:'), []);
});

test('a burst closes at endsAt and none opens after it', () => {
  const r = rig({ endsAt: new Date(1e12 + 3_600_000).toISOString() });
  assert.ok(burstTick(r.db, r.burst));
  r.at(1e12 + 3_600_000);
  assert.equal(burstTick(r.db, r.burst), null, 'at endsAt the burst closes');
  assert.equal(r.db.kvKeys('burst:row:').filter(k => r.db.event(`engine:burst-closed:${k.slice('burst:row:'.length)}`)).length, 1);
  assert.equal(r.end(), null, 'and no burst opens after it');
  assert.equal(r.opened().length, 1);
  // A burst that closes before endsAt and is not stopped opens again on the next tick.
  const s = rig();
  const first = burstTick(s.db, s.burst);
  assert.ok(closeBurst(s.db, 'closed by an earlier version'));
  s.at(s.now() + 1000);
  assert.notEqual(burstTick(s.db, s.burst).id, first.id);
});

test('a stopped burst stays stopped until the owner starts it again', () => {
  const r = rig();
  const first = burstTick(r.db, r.burst);
  assert.equal(stopBurst(r.db, 'by hand'), true);
  assert.equal(openBurst(r.db), null);
  assert.equal(burstStopped(r.db), 'by hand');
  for (let i = 0; i < 6; i++) assert.equal(r.end(), null, 'no run opens it');
  r.at(r.now() + 48 * 3_600_000);
  assert.equal(burstTick(r.db, r.burst), null, 'and no time does');
  assert.equal(stopBurst(r.db, 'by hand'), false, 'a second stop finds no burst open');
  assert.equal(startBurst(r.db), true);
  assert.equal(burstStopped(r.db), null);
  const next = burstTick(r.db, r.burst);
  assert.equal(next.state, 'starting');
  assert.notEqual(next.id, first.id);
  assert.equal(startBurst(r.db), false, 'a start with no stop changes nothing');
  assert.equal(burstTick(r.db, r.burst).id, next.id);
});

test('status --json reports the open burst, why it is stopped and burst.cellDone, and no count of runs in a row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  cpSync(join(root, 'template'), dir, { recursive: true });
  const f = join(dir, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(f, 'utf8'));
  cfg.adapters = { ...cfg.adapters, agent: { ...cfg.adapters?.agent, burst: { endsAt: '2099-01-01T00:00:00Z' } } };
  writeFileSync(f, JSON.stringify(cfg));
  mkdirSync(join(dir, 'state'), { recursive: true });
  const status = () => JSON.parse(execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } })).burst;
  const text = () => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status'], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } });
  let t = Date.now(), n = 0;
  let db = open(join(dir, 'state/work.db'), { now: () => t });
  const settings = burstOf(cfg.adapters.agent.burst, t);
  db.kv('burst:at', `${t - 1}:0`);
  const end = () => {
    const id = `T-${++n}`, run = `${id}#1`;
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'priv' });
    db.startRun({ id: run, ticket: id, job: 'build', lane: 'x', owner: 'me' });
    db.setStep(run, 'push', 'done', `of/${id}`);
    t += 1000; db.moveRun(run, ['running'], 'done'); t += 1000;
    burstTick(db, settings);
  };
  end(); end();
  db.raw.close();
  const first = status();
  assert.deepEqual({ ...first, open: first.open.state }, { open: 'starting', stopped: null, cellDone: { count: 0, last: [] } });
  assert.equal('streak' in first || 'count' in first || 'after' in first, false, 'no count of runs is reported');
  db = open(join(dir, 'state/work.db'), { now: () => t });
  stopBurst(db, 'by hand');
  for (let i = 0; i < 4; i++) end();
  db.raw.close();
  const s = status();
  assert.deepEqual([s.open, s.stopped], [null, 'by hand'], 'a stopped burst names why');
  assert.match(text(), /burst: stopped \(by hand\); outcome-factory burst start starts it again\nburst cells: 0 runs ended done on a burst cell/);
  assert.doesNotMatch(text(), /streak|in a row/);
  db = open(join(dir, 'state/work.db'), { now: () => t });
  startBurst(db);
  burstTick(db, settings);
  db.raw.close();
  assert.match(text(), /burst starting: 4 cells asked, 0 running/);
  assert.doesNotMatch(text(), /done remote runs in a row/);
  // A run that ended done on a burst cell shows in cellDone, with its id.
  db = open(join(dir, 'state/work.db'), { now: () => t });
  db.upsertTicket({ id: 'C-1', source: 'test', job: 'review', repo: 'priv' });
  db.startRun({ id: 'C-1#1', ticket: 'C-1', job: 'review', lane: 'x', owner: 'me' });
  db.kv(`${SLOT}C-1#1`, 'cell-a');
  t += 1000; db.moveRun('C-1#1', ['running'], 'done'); t += 1000;
  burstTick(db, settings);
  db.raw.close();
  assert.deepEqual(status().cellDone, { count: 1, last: ['C-1#1'] });
  assert.match(text(), /burst cells: 1 runs ended done on a burst cell \(last C-1#1\)/);
});
