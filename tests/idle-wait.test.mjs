// Work that waits while a slot is free: the runs that have waited for a slot longer than a limit while a place that is up has a free
// slot (src/idle-wait.mjs). The tick raises one alarm when that list holds for two ticks in a row, and clears it when it is empty;
// `slots check --idle-waits` prints how many times it was raised in the window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, DOWN } from '../adapters/agent/remote.mjs';
import { markSlotWait } from '../src/router.mjs';
import { idleWaits, watchIdleWaits, idleRaises, IDLE_ALARM, IDLE_WAIT_MS, IDLE_START_MS } from '../src/idle-wait.mjs';

const MIN = 60_000;
const at = () => { const c = { t: 1_000_000 }; c.now = () => c.t; return c; };
const work = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'push' }] };
const merge = { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }, { id: 'merged', kind: 'wait' }] };

// A run that waits; `slot`: it found no free slot (the mark the tick writes), `until`: what ends its wait, `rb`: its runbook.
function waiting(db, id, { slot = true, until = { kind: 'time', at: db.now() }, rb = work, step = 'build/make', job = 'build', remote = false } = {}) {
  db.upsertTicket({ id, source: 'test', job, repo: 'x', outcome: 'o' });
  const run = `${id}#1`;
  assert.ok(db.startRun({ id: run, ticket: id, job, lane: 'x', ttl: 60_000, runbook: rb }));
  db.setStep(run, step, 'waiting', { until, ...(remote && { remote: true }) });
  assert.ok(db.moveRun(run, ['running'], 'waiting'));
  if (slot) markSlotWait(db, run);
  return run;
}

test('a run that waited for a slot past the limit while a place has a free slot is listed, with the places', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'a');
  c.t += IDLE_WAIT_MS + 1;
  const got = idleWaits(db, { free: { local: 0, remote: 1, burst: 0 } });
  assert.deepEqual(got.runs.map(r => r.run), [run]);
  assert.deepEqual(got.places, ['remote']);
  assert.equal(got.oldestMs, IDLE_WAIT_MS + 1);
  assert.equal(IDLE_WAIT_MS, 2 * MIN, 'the default limit is 2 minutes');
});

test('a run under the limit is not listed, and the limit is a setting', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  waiting(db, 'a');
  c.t += IDLE_WAIT_MS - 1;
  assert.equal(idleWaits(db, { free: { local: 1 } }).runs.length, 0);
  assert.equal(idleWaits(db, { free: { local: 1 }, limitMs: MIN }).runs.length, 1);
});

test('with no free slot on any place that is up, nothing is listed', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  waiting(db, 'a');
  c.t += 10 * MIN;
  assert.deepEqual(idleWaits(db, { free: { local: 0, remote: 0, burst: 0 } }), { runs: [], places: [], oldestMs: 0 });
  assert.equal(idleWaits(db, { free: {} }).runs.length, 0);
});

test('a run that waits on a pull request, a question, a blocker, a timed retry not yet due, or with no slot mark, and a side job, are not listed', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  waiting(db, 'pr', { rb: merge, step: 'build/merged', until: { kind: 'event', events: ['merged'] } });
  waiting(db, 'q', { until: { kind: 'question', ticket: 'q', round: 1 } });
  waiting(db, 'b', { until: { kind: 'ticket', ticket: 'other' } });
  waiting(db, 't', { until: { kind: 'time', at: db.now() + 60 * MIN } });
  waiting(db, 'n', { slot: false });
  waiting(db, 's', { job: 'report' });
  c.t += 10 * MIN;
  assert.deepEqual(idleWaits(db, { free: { local: 3, remote: 3, burst: 3 } }).runs.map(r => r.run), []);
});

test('the alarm raises once after two ticks in a row, keeps one key, and clears itself when the list is empty', () => {
  const c = at(), db = open(':memory:', { now: c.now }), state = { bootAt: c.t };
  waiting(db, 'a'); waiting(db, 'b');
  c.t += IDLE_START_MS + IDLE_WAIT_MS + 5 * MIN;
  const free = { local: 1, remote: 0, burst: 2 };
  watchIdleWaits(db, { free, state });
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'one tick is not enough');
  watchIdleWaits(db, { free, state });
  const a = db.alarms().find(x => x.key === IDLE_ALARM);
  assert.ok(a, 'raised on the second tick');
  assert.match(a.text, /2 runs wait for a slot/);
  assert.match(a.text, /the oldest for 9 minutes/);
  assert.match(a.text, /this machine 1/);
  assert.match(a.text, /Railway 2/);
  watchIdleWaits(db, { free, state }); watchIdleWaits(db, { free, state });
  assert.equal(db.alarms().filter(x => x.key.startsWith('slots:')).length, 1, 'one key, not one for each run');
  assert.equal(idleRaises(db, { hours: 24 }), 1, 'raised once');
  watchIdleWaits(db, { free: { local: 0 }, state });
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'cleared when the list is empty');
  watchIdleWaits(db, { free, state }); watchIdleWaits(db, { free, state });
  assert.equal(idleRaises(db, { hours: 24 }), 2, 'a new raise after a clear is logged again');
});

test('no raise in the first 2 minutes after an engine start', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  waiting(db, 'a');
  c.t += 10 * MIN;
  const state = { bootAt: c.t };
  for (let i = 0; i < 4; i++) { c.t += 20_000; watchIdleWaits(db, { free: { local: 1 }, state }); }
  assert.equal(db.alarmed(IDLE_ALARM).count, 0);
  c.t += IDLE_START_MS;
  watchIdleWaits(db, { free: { local: 1 }, state }); watchIdleWaits(db, { free: { local: 1 }, state });
  assert.equal(db.alarmed(IDLE_ALARM).count, 1);
});

test('the tick raises the alarm while a run waits for this machine and the other machine has a free slot', async () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // One slot here, one on the other machine, which takes the repository `far` only: a ticket of `near` runs only here.
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['far'] });
  const held = [];
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 2, rank: 1 }], slots: 2, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] } }, code: { make: () => new Promise(ok => held.push(() => ok({ ok: true }))) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  db.upsertTicket({ id: 'h', source: 'test', job: 'build', repo: 'near', outcome: 'o', labels: ['stream:sys'] });
  await ctl.tick(); // h takes the one slot here
  const run = waiting(db, 'w', { rb: work });
  db.upsertTicket({ id: 'w', source: 'test', job: 'build', repo: 'near', outcome: 'o', labels: ['stream:sys'] });
  c.t += IDLE_START_MS + IDLE_WAIT_MS + MIN;
  await ctl.tick(); await ctl.tick();
  assert.equal(db.run(run).state, 'waiting');
  const a = db.alarms().find(x => x.key === IDLE_ALARM);
  assert.ok(a, 'raised');
  assert.match(a.text, /the other machine 1/);
  for (const go of held.splice(0)) go();
  await ctl.settle();
});

test('a free slot of this machine counts only for a run that may take it; a free slot of the other machine or Railway counts for every run', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const kept = waiting(db, 'kept'), here = waiting(db, 'here');
  c.t += IDLE_WAIT_MS + 1;
  const mayLocal = r => r.ticket !== 'kept';
  assert.deepEqual(idleWaits(db, { free: { local: 1 }, mayLocal }).runs.map(r => r.run), [here], 'the run this machine would not take is not listed');
  assert.deepEqual(idleWaits(db, { free: { local: 1 }, mayLocal: () => false }), { runs: [], places: [], oldestMs: 0 });
  const both = idleWaits(db, { free: { local: 1, remote: 1 }, mayLocal: () => false });
  assert.deepEqual(both.runs.map(r => r.run).sort(), [here, kept].sort());
  assert.deepEqual(both.places, ['remote'], 'only the places that count for a listed run are named');
  assert.deepEqual(idleWaits(db, { free: { burst: 2 }, mayLocal: () => false }).runs.length, 2);
});

test('the tick raises no alarm for a free slot of this machine when the run is placed again and this machine would not take it', async () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // This machine takes only a ticket no other place can host; the other machine may host `far` but is down, so it frees no slot.
  // The run's job came back from the other machine, so it is placed again (src/place.mjs seats), and this machine does not take it.
  const remote = remoteOf({ cmd: ['runner'], slots: 1, repos: ['far'], thisMachine: 'needed' });
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 2, rank: 1 }], slots: 2, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] } }, code: { make: async () => ({ ok: true }) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  const run = waiting(db, 'w', { rb: work, remote: true });
  db.upsertTicket({ id: 'w', source: 'test', job: 'build', repo: 'far', outcome: 'o', labels: ['stream:sys'] });
  db.kv(DOWN, c.t + 24 * 60 * MIN);
  c.t += IDLE_START_MS + IDLE_WAIT_MS + MIN;
  await ctl.tick(); await ctl.tick(); await ctl.tick();
  assert.equal(db.run(run).state, 'waiting', 'this machine does not take it');
  assert.ok(idleWaits(db, { free: { local: 1 } }).runs.length, 'it still waits for a slot past the limit');
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'no alarm: the free slot here is not one it may take');
  await ctl.settle();
});

test('slots check --idle-waits prints the raises in the window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-idle-')), file = join(dir, 'outcome-factory.json'), path = join(dir, 'of.db');
  writeFileSync(file, JSON.stringify({ db: 'of.db', slots: 1, lanes: [{ id: 'x', slots: 1 }] }));
  const c = { t: Date.now() - 30 * 3600_000 }, db = open(path, { now: () => c.t });
  waiting(db, 'a');
  c.t += IDLE_START_MS + IDLE_WAIT_MS + MIN;
  const state = { bootAt: c.t - IDLE_START_MS - 1 };
  const twice = () => { watchIdleWaits(db, { free: { local: 1 }, state }); watchIdleWaits(db, { free: { local: 1 }, state }); watchIdleWaits(db, { free: {}, state }); };
  twice();                   // 30 hours ago: outside the default 24 hours
  c.t = Date.now() - 3600_000;
  twice(); twice();          // an hour ago: twice
  db.close();
  const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
  const run = (...a) => execFileSync('node', [bin, '--config', file, 'slots', 'check', '--idle-waits', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.equal(run(), '2');
  assert.equal(run('--hours', '48'), '3');
});
