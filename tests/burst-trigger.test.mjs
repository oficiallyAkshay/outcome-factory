// A burst (adapters.agent.burst, src/burst.mjs): five runs in a row that end done on the other machine open one burst.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { burstOf, burstTick, burstStreak, openBurst, closeBurst, cellStarted, FAR, SLOT, CELL, NO_CELL } from '../src/burst.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function rig(settings = {}) {
  let t = 1e12, n = 0;
  const db = open(':memory:', { now: () => t });
  const burst = burstOf(settings, t);
  // One run that ends: far (it took a remote cell), its end state and its job; a build pushed its branch unless pushed is false.
  const end = ({ far = true, state = 'done', job = 'build', pushed = true } = {}) => {
    const id = `T-${++n}`, run = `${id}#1`;
    db.upsertTicket({ id, source: 'test', job, repo: 'priv' });
    assert.ok(db.startRun({ id: run, ticket: id, job, lane: 'x', owner: 'me' }));
    if (far) db.kv(`${FAR}${run}`, 1);
    if (job === 'build') db.setStep(run, 'push', 'done', pushed ? `of/${id}` : 'no-change');
    t += 1000;
    assert.ok(db.moveRun(run, ['running'], state));
    t += 1000;
    return burstTick(db, burst);
  };
  // The burst-opened events raised so far, found by key from each burst row (eventsOf lists only the events a proof waits for).
  const opened = () => db.kvKeys('burst:row:').map(k => db.event(`engine:burst-opened:${k.slice('burst:row:'.length)}`)).filter(Boolean);
  return { db, burst, end, opened, at: v => { t = v; }, now: () => t };
}

test('five done remote runs in a row open one burst', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) assert.equal(r.end(), null, `${i + 1} done runs open nothing`);
  const b = r.end();
  assert.deepEqual({ state: b.state, cells: b.cells, running: b.running }, { state: 'starting', cells: 4, running: 0 });
  assert.equal(typeof b.openedAt, 'number');
  assert.equal(r.opened().length, 1, 'the event burst-opened is raised once');
  assert.equal(r.opened()[0].payload.cells, 4);
});

test('a failed run between resets the count', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ state: 'failed' }), null);
  for (let i = 0; i < 4; i++) assert.equal(r.end(), null, 'the count started again from 0');
  assert.equal(r.end({ state: 'cancelled' }), null, 'a stopped run resets it too');
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end().state, 'starting');
});

test('a local run and a side job do not count', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ far: false }), null, 'a local run resets the count');
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(r.end({ job: 'filing' }), null, 'a side job resets the count');
  for (let i = 0; i < 4; i++) r.end();
  // A run still working counts for nothing.
  r.db.upsertTicket({ id: 'W-1', source: 'test', job: 'build', repo: 'priv' });
  assert.ok(r.db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build', lane: 'x', owner: 'me' }));
  r.db.kv(`${FAR}W-1#1`, 1);
  assert.equal(burstTick(r.db, r.burst), null);
  assert.equal(r.end().state, 'starting');
});

test('a second five while a burst is open opens no second burst', () => {
  const r = rig({ after: 2 });
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  r.end();
  const first = r.end();
  for (let i = 0; i < 6; i++) assert.equal(r.end().id, first.id);
  assert.equal(r.opened().length, 1);
});

test('a burst closes at endsAt and the count restarts at 0', () => {
  const r = rig({ after: 2, endsAt: new Date(1e12 + 3_600_000).toISOString() });
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  r.end(); r.end();
  assert.ok(openBurst(r.db));
  r.at(1e12 + 3_600_000);
  assert.equal(burstTick(r.db, r.burst), null, 'at endsAt the burst closes');
  assert.equal(r.db.kv('burst:count'), '0');
  assert.equal(r.db.kvKeys('burst:row:').filter(k => r.db.event(`engine:burst-closed:${k.slice('burst:row:'.length)}`)).length, 1);
  // The cell provider's close works the same way.
  const s = rig({ after: 1 });
  s.db.kv('burst:at', `${s.now() - 1}:0`);
  s.end();
  assert.ok(closeBurst(s.db, 'cells gone'));
  assert.equal(openBurst(s.db), null);
  assert.equal(s.end().state, 'starting', 'after a close the count starts again and a new burst may open');
  assert.equal(s.opened().length, 2);
});

test('a done build run with no pushed branch resets the count like a failed run', () => {
  const r = rig();
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  for (let i = 0; i < 4; i++) r.end();
  assert.equal(burstStreak(r.db), 4);
  assert.equal(r.end({ pushed: false }), null, 'a build that pushed nothing opens no burst');
  assert.equal(burstStreak(r.db), 0);
  for (let i = 0; i < 4; i++) assert.equal(r.end(), null, 'the count started again from 0');
  assert.equal(r.end({ job: 'review' }).state, 'starting', 'a run of another job needs no push');
});

test('status --json reports burst.streak, burst open or not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  cpSync(join(root, 'template'), dir, { recursive: true });
  const f = join(dir, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(f, 'utf8'));
  cfg.adapters = { ...cfg.adapters, agent: { ...cfg.adapters?.agent, burst: { after: 3, endsAt: '2099-01-01T00:00:00Z' } } };
  writeFileSync(f, JSON.stringify(cfg));
  mkdirSync(join(dir, 'state'), { recursive: true });
  const status = () => JSON.parse(execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } })).burst;
  let t = Date.now(), n = 0;
  let db = open(join(dir, 'state/work.db'), { now: () => t });
  const settings = burstOf(cfg.adapters.agent.burst, t);
  db.kv('burst:at', `${t - 1}:0`);
  const end = () => {
    const id = `T-${++n}`, run = `${id}#1`;
    db.upsertTicket({ id, source: 'test', job: 'build', repo: 'priv' });
    db.startRun({ id: run, ticket: id, job: 'build', lane: 'x', owner: 'me' });
    db.kv(`${FAR}${run}`, 1);
    db.setStep(run, 'push', 'done', `of/${id}`);
    t += 1000; db.moveRun(run, ['running'], 'done'); t += 1000;
    burstTick(db, settings);
  };
  end(); end();
  db.raw.close();
  assert.deepEqual(status(), { streak: 2, open: null, cellDone: { count: 0, last: [] } }, 'reported with no burst open');
  db = open(join(dir, 'state/work.db'), { now: () => t });
  for (let i = 0; i < 4; i++) end();
  db.raw.close();
  const s = status();
  assert.equal(s.streak, 6, 'a burst opening does not set the streak back');
  assert.equal(s.open.state, 'starting');
  // A run that ended done on a burst cell shows in cellDone, with its id.
  db = open(join(dir, 'state/work.db'), { now: () => t });
  db.upsertTicket({ id: 'C-1', source: 'test', job: 'review', repo: 'priv' });
  db.startRun({ id: 'C-1#1', ticket: 'C-1', job: 'review', lane: 'x', owner: 'me' });
  db.kv(`${SLOT}C-1#1`, 'cell-a');
  t += 1000; db.moveRun('C-1#1', ['running'], 'done'); t += 1000;
  burstTick(db, settings);
  db.raw.close();
  assert.deepEqual(status().cellDone, { count: 1, last: ['C-1#1'] });
  const text = execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), 'status'], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } });
  assert.match(text, /burst cells: 1 runs ended done on a burst cell \(last C-1#1\)/);
});

test('a burst that stays starting with no cell closes after idleMinutes, with one alarm', () => {
  const r = rig({ after: 1, idleMinutes: 20 });
  r.db.kv('burst:at', `${r.now() - 1}:0`);
  const b = r.end();
  r.at(b.openedAt + 19 * 60_000);
  assert.equal(burstTick(r.db, r.burst)?.id, b.id, 'not yet 20 minutes');
  r.at(b.openedAt + 20 * 60_000);
  assert.equal(burstTick(r.db, r.burst), null, 'closed');
  assert.equal(JSON.parse(r.db.kv(`burst:row:${b.id}`)).why, 'no cell started in 20 minutes');
  const alarm = r.db.alarms().find(a => a.key === NO_CELL);
  assert.match(alarm.text, new RegExp(`The burst ${b.id} closed: no cell started in 20 minutes`));
  // The count runs again: the next done remote run opens a new burst.
  assert.notEqual(r.end().id, b.id);
  // A burst with a cell record, or one whose cell started, is not closed by this rule; a started cell clears the alarm.
  const n = openBurst(r.db);
  r.db.kv(`${CELL}cell-a`, JSON.stringify({ id: 'cell-a', state: 'starting' }));
  r.at(n.openedAt + 60 * 60_000);
  assert.equal(burstTick(r.db, r.burst)?.id, n.id);
  cellStarted(r.db);
  assert.equal(openBurst(r.db).state, 'open');
  assert.equal(r.db.alarms().some(a => a.key === NO_CELL), false);
  r.db.kvDelete(`${CELL}cell-a`);
  assert.equal(burstTick(r.db, r.burst)?.id, n.id, 'an open burst closes only when the provider stops its last cell');
});
