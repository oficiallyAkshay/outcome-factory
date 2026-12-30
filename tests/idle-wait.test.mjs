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
import { remoteOf, DOWN, PLACE } from '../adapters/agent/remote.mjs';
import { FAILED_AT } from '../adapters/agent/cells.mjs';
import { CELL } from '../src/burst.mjs';
import { markSlotWait, clearHeldSlotWaits } from '../src/router.mjs';
import { idleWaitCauses, idleWaits, watchIdleWaits, idleRaises, IDLE_ALARM, IDLE_WAIT_MS, IDLE_START_MS, IDLE_CLEAR_MS } from '../src/idle-wait.mjs';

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
  assert.equal(db.alarmed(IDLE_ALARM).count, 1, 'an empty list for one tick does not clear it');
  c.t += IDLE_CLEAR_MS;
  watchIdleWaits(db, { free: { local: 0 }, state });
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'cleared once the list stayed empty for the quiet spell');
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

test('the tick raises the alarm for a free slot of this machine only once the waiting run failed on the other machine', async () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // One slot here, one on the other machine; the rule gives the first run, h, the other machine's slot. The work stream allows one run
  // at a time, so w waits while the slot here is free.
  const remote = remoteOf({ cmd: ['runner'], slots: 1 });
  const held = [];
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 1, rank: 1 }, { id: 'spare', slots: 1, rank: 2 }], slots: 2, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] } }, code: { make: () => new Promise(ok => held.push(() => ok({ ok: true }))) }, adapters: { agent: { remoteSlots: remote } }, log: () => {} });
  db.upsertTicket({ id: 'h', source: 'test', job: 'build', repo: 'near', outcome: 'o', labels: ['stream:sys'] });
  await ctl.tick();
  const run = waiting(db, 'w', { rb: work });
  db.upsertTicket({ id: 'w', source: 'test', job: 'build', repo: 'near', outcome: 'o', labels: ['stream:sys'] });
  c.t += IDLE_START_MS + IDLE_WAIT_MS + MIN;
  await ctl.tick(); await ctl.tick();
  assert.equal(db.run(run).state, 'waiting');
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'the run failed nowhere: the free slot here is not one it may take');
  db.kvJson(`${FAILED_AT}${run}`, [{ at: 'other', why: 'refused' }]);
  await ctl.tick(); await ctl.tick();
  const a = db.alarms().find(x => x.key === IDLE_ALARM);
  assert.ok(a, 'raised once the run failed on the other machine');
  assert.match(a.text, /this machine 1/);
  for (const go of held.splice(0)) go();
  await ctl.settle();
});

test('a free slot of this machine counts for a run only once it failed on every other place; a free slot elsewhere counts for every run not failed there', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // The other machine and a Railway cell are both up, so the rule sends a run there first (adapters/agent/cells.mjs placesLeft).
  const remote = remoteOf({ cmd: ['runner'], slots: 1 });
  db.kvJson(`${CELL}c1`, { id: 'c1', state: 'up' });
  const fresh = waiting(db, 'fresh'), half = waiting(db, 'half'), both = waiting(db, 'both');
  db.kvJson(`${FAILED_AT}${half}`, [{ at: 'other', why: 'refused' }]);
  db.kvJson(`${FAILED_AT}${both}`, [{ at: 'other', why: 'refused' }, { at: 'cells', why: 'refused' }]);
  c.t += IDLE_WAIT_MS + 1;
  assert.deepEqual(idleWaits(db, { free: { local: 1 }, remote }).runs.map(r => r.run), [both], 'only the run that failed on both other places may take this machine');
  const other = idleWaits(db, { free: { remote: 1 }, remote });
  assert.deepEqual(other.runs.map(r => r.run).sort(), [fresh].sort(), 'a free slot of the other machine counts for each run that has not failed there');
  assert.deepEqual(idleWaits(db, { free: { burst: 1 }, remote }).runs.map(r => r.run).sort(), [fresh, half].sort(), 'a free Railway slot counts for each run that has not failed on a cell');
  const all = idleWaits(db, { free: { local: 1, remote: 1 }, remote });
  assert.deepEqual(all.runs.map(r => r.run).sort(), [both, fresh].sort());
  assert.deepEqual(all.places, ['local', 'remote'], 'only the places that count for a listed run are named');
});

test('the tick raises no alarm for a free slot of this machine while the run has not failed on the other machine, which is down', async () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // The other machine is in the settings but down, so it frees no slot; the run has failed nowhere, so the rule does not give it this machine.
  const remote = remoteOf({ cmd: ['runner'], slots: 1 });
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

test('slots check --idle-waits prints the waits over 2 minutes in the window, and --why lists each', () => {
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
  assert.equal(run(), '0', 'it counts the waits over 2 minutes, not the alarm raises');
  assert.equal(run('--hours', '48'), '0');
  const d2 = open(path, { now: () => Date.now() });
  recordIdleWaits(d2, { free: { local: 1 }, ready: [{ ticket: 'zz', places: ['local'], rule: 'line' }], now: Date.now() - 600_000 });
  recordIdleWaits(d2, { free: { local: 1 }, ready: [{ ticket: 'zz', places: ['local'], rule: 'line' }], now: Date.now() });
  d2.close();
  assert.equal(run(), '2', 'the ticket zz and the run a, both beside the free slot for 10 minutes');
  assert.match(run('--why'), /zz: free this machine: line[\s\S]*\n2$/);
});

test('an engine start clears a standing alarm without counting a recovery', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  db.alarm({ key: IDLE_ALARM, text: '1 run wait for a slot while a slot is free.' });
  watchIdleWaits(db, { free: { local: 1 }, state: { bootAt: c.t } });
  assert.equal(db.alarmed(IDLE_ALARM).count, 0, 'the old alarm is cleared at the start');
  const row = db.alarmRows().find(x => x.key === IDLE_ALARM);
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), [], 'a restart is no recovery of the cause');
});

import { recordIdleWaits, idleWaitLog, idleWaitLines } from '../src/idle-wait.mjs';

test('a ready ticket beside a free slot that can host it is counted after 2 minutes and not before; one with no such slot is not', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const ready = [{ ticket: 'r1', places: ['remote'], rule: 'its turn has not come' }, { ticket: 'r2', places: ['burst'], rule: 'x' }];
  recordIdleWaits(db, { free: { remote: 1, burst: 0 }, ready });
  c.t += IDLE_WAIT_MS - 1;
  recordIdleWaits(db, { free: { remote: 1, burst: 0 }, ready });
  assert.equal(idleWaitLog(db).length, 0, 'not before 2 minutes');
  c.t += 2;
  recordIdleWaits(db, { free: { remote: 1, burst: 0 }, ready });
  c.t += MIN;
  recordIdleWaits(db, { free: { remote: 1, burst: 0 }, ready });
  const got = idleWaitLog(db);
  assert.deepEqual(got.map(w => w.ticket), ['r1'], 'counted once; the slot of r2 that cannot host it (none free) is no free slot for it');
  assert.match(idleWaitLines(got)[0], /r1: free the other machine: its turn has not come/);
});

test('a wait that ends before the limit is forgotten and never counted; a run beside a free slot is counted with its cause', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  recordIdleWaits(db, { free: { local: 1 }, ready: [{ ticket: 'g', places: ['local'] }] });
  c.t += MIN;
  recordIdleWaits(db, { free: { local: 1 }, ready: [] });
  c.t += 5 * MIN;
  recordIdleWaits(db, { free: { local: 1 }, ready: [{ ticket: 'g', places: ['local'] }] });
  assert.equal(idleWaitLog(db).length, 0, 'the clock of g started again');
  const run = waiting(db, 'w');
  c.t += 10 * MIN;
  recordIdleWaits(db, { free: { burst: 1 } });
  c.t += 3 * MIN;
  recordIdleWaits(db, { free: { burst: 1 } });
  const got = idleWaitLog(db);
  assert.deepEqual(got.map(w => w.run), [run]);
  assert.match(got[0].rule, /Railway could host it/);
});

test('a waiting run that keeps its place on the other machine is not listed for a free Railway slot', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'placed');
  db.kv(`${PLACE}${run}`, 'remote');
  c.t += 10 * MIN;
  assert.equal(idleWaits(db, { free: { local: 0, remote: 0, burst: 1 } }).runs.length, 0);
  assert.deepEqual(idleWaits(db, { free: { local: 0, remote: 1, burst: 1 } }).places, ['remote']);
});

test('a waiting run that keeps a Railway cell is listed only for a free Railway slot', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'cell');
  db.kv(`${PLACE}${run}`, 'burst:c1');
  c.t += 10 * MIN;
  assert.equal(idleWaits(db, { free: { local: 1, remote: 1, burst: 0 } }).runs.length, 0);
  assert.deepEqual(idleWaits(db, { free: { local: 1, remote: 1, burst: 1 } }).places, ['burst']);
});

test('a run held for a later time loses its old mark, so a hold that ended long ago is no idle wait', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const held = waiting(db, 'held', { until: { kind: 'time', at: c.t + 79 * 60 * MIN } }), free = waiting(db, 'free');
  c.t += 78 * 60 * MIN;
  clearHeldSlotWaits(db, r => r.id === held);
  c.t += 2 * 60 * MIN; // the hold is over now
  assert.deepEqual(idleWaits(db, { free: { burst: 1 } }).runs.map(r => r.run), [free]);
  markSlotWait(db, held);
  assert.equal(idleWaits(db, { free: { burst: 1 } }).runs.length, 1, 'the held run waits from its first pass without a slot, not from the old mark');
});

test('an alarm left by an earlier engine process clears with no recovery, even when the first tick comes late', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  db.alarm({ key: IDLE_ALARM, text: '1 run wait for a slot while a slot is free.' });
  const state = { bootAt: c.t - IDLE_START_MS - 5 * MIN };
  watchIdleWaits(db, { free: { local: 1 }, state });
  assert.equal(db.alarmed(IDLE_ALARM).count, 0);
  const row = db.alarmRows().find(x => x.key === IDLE_ALARM);
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), [], 'this process never raised it, so its clear is no recovery');
});

test('a list that comes and goes within minutes is one alarm and no recovery until it stays empty', () => {
  const c = at(), db = open(':memory:', { now: c.now }), state = { bootAt: c.t };
  waiting(db, 'a');
  c.t += IDLE_START_MS + IDLE_WAIT_MS + 5 * MIN;
  const on = { local: 1 }, off = { local: 0 };
  for (let i = 0; i < 3; i++) {
    watchIdleWaits(db, { free: on, state }); watchIdleWaits(db, { free: on, state });
    c.t += 20_000; watchIdleWaits(db, { free: off, state }); c.t += 20_000;
  }
  assert.equal(db.alarmed(IDLE_ALARM).count, 1, 'still the one alarm');
  assert.equal(idleRaises(db, { hours: 24 }), 1, 'raised once, not three times');
  const row = db.alarmRows().find(x => x.key === IDLE_ALARM);
  assert.deepEqual(JSON.parse(row.recovered_at ?? '[]'), [], 'no recovery while it flaps');
});

test('a run whose free places change while it waits is logged once for that wait', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'a');
  c.t += IDLE_WAIT_MS + 1;
  recordIdleWaits(db, { free: { remote: 1, burst: 1 } }); // first seen
  c.t += IDLE_WAIT_MS + 1;
  recordIdleWaits(db, { free: { remote: 1, burst: 1 } });
  assert.equal(idleWaitLog(db).length, 1);
  c.t += MIN; recordIdleWaits(db, { free: {} }); // the places go: the row drops out
  c.t += MIN; recordIdleWaits(db, { free: { burst: 1 } }); // and comes back as a new row
  c.t += MIN; recordIdleWaits(db, { free: { remote: 1 } });
  c.t += IDLE_WAIT_MS + 1; recordIdleWaits(db, { free: { remote: 1 } });
  assert.equal(idleWaitLog(db).length, 1, 'the same wait is not logged again');
  assert.equal(idleWaitLog(db)[0].run, run);
});

test('a waiting run with a pull request open and no step to start is not logged as waiting for a slot', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'p');
  db.raw.prepare(`UPDATE steps SET state='done' WHERE run=?`).run(run); // no waiting step is held
  db.setPr(run, 295);
  c.t += IDLE_WAIT_MS + 1;
  assert.equal(idleWaits(db, { free: { remote: 1 } }).runs.length, 0);
  recordIdleWaits(db, { free: { remote: 1 } });
  assert.equal(idleWaitLog(db).length, 0);
});

test('a ready ticket whose free places change between ticks is logged once for that wait', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const one = places => [{ ticket: 'r1', places, rule: 'its turn has not come' }];
  recordIdleWaits(db, { free: { remote: 1, burst: 1 }, ready: one(['remote', 'burst']) });
  c.t += IDLE_WAIT_MS + 1;
  recordIdleWaits(db, { free: { remote: 1, burst: 1 }, ready: one(['remote', 'burst']) });
  assert.equal(idleWaitLog(db).length, 1);
  c.t += MIN; recordIdleWaits(db, { free: { remote: 0, burst: 0 }, ready: [] }); // no place is free: the row drops out
  c.t += MIN; recordIdleWaits(db, { free: { burst: 1 }, ready: one(['burst']) }); // it returns with another list of places
  c.t += IDLE_WAIT_MS + 1; recordIdleWaits(db, { free: { burst: 1 }, ready: one(['burst']) });
  assert.equal(idleWaitLog(db).length, 1, 'the same wait is not logged again');
});

test('a run whose work could not be saved to move is no idle wait, and the list says why', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'h');
  db.alarm({ key: `handoff:${run}`, ticket: 'h', text: 'cannot move' });
  c.t += IDLE_WAIT_MS + 1;
  const got = idleWaits(db, { free: { burst: 1 } });
  assert.equal(got.runs.length, 0);
  assert.match(got.held[0].why, /could not be saved/);
});

test('a run whose ticket is held by a blocker keeps no idle wait, and the list says why', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'k');
  db.upsertTicket({ id: 'other', source: 'test', job: 'build', repo: 'x', outcome: 'o' });
  db.upsertTicket({ id: 'k', source: 'test', job: 'build', repo: 'x', outcome: 'o', blockers: ['other'] });
  c.t += IDLE_WAIT_MS + 1;
  const got = idleWaits(db, { free: { burst: 5 } });
  assert.equal(got.runs.length, 0, 'the router starts nothing for a held ticket, so no free slot is idle for it');
  assert.equal(got.held[0].run, run);
  assert.match(got.held[0].why, /Blocked by other/);
});

test('cause: a run held on a quiet-moment event wait keeps an old slot mark and is no idle wait', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  // The shape of a run that asked to wait for a moment with no run on the other machine: an agent step, an event wait with no recheck.
  waiting(db, 'quiet', { until: { kind: 'event', events: ['never'], recheck: false } });
  c.t += 5 * 24 * 60 * MIN;
  assert.equal(idleWaits(db, { free: { remote: 3, burst: 5 } }).runs.length, 0, 'its event has not come');
});

test('cause: a run whose ticket may not move loses its old slot mark at the next tick', async () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const ctl = createController(db, { lanes: [{ id: 'sys', slots: 2, rank: 1 }], slots: 2, runbooks: { build: { id: 'build', steps: [{ id: 'make', kind: 'code', run: 'make' }] } }, code: { make: async () => ({ ok: true }) }, adapters: { agent: {} }, log: () => {} });
  const run = waiting(db, 'off');
  db.upsertTicket({ id: 'off', source: 'test', job: 'build', repo: 'x', outcome: 'o', labels: ['stream:nowhere'] });
  c.t += 5 * 24 * 60 * MIN;
  await ctl.tick();
  assert.equal(db.kv(`slotwait:${run}`), null, 'a ticket the router may not move starts nothing, so it waits for no slot');
  await ctl.settle();
});

test('each counted wait keeps its step, cause, slot states and length; one cause group counts once and never beside a full, down, held or zero place', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  const run = waiting(db, 'w');
  const ready = [
    { ticket: 'r1', places: ['remote'], rule: 'x', cause: 'not-picked', line: 'src/a.mjs' },
    { ticket: 'r2', places: ['burst'], rule: 'x', cause: 'no-place', line: 'src/b.mjs' }, // full
    { ticket: 'r3', places: ['local'], rule: 'x', cause: 'no-place', line: 'src/b.mjs' }, // held
    { ticket: 'r4', places: ['remote'], rule: 'x', cause: 'no-place', line: 'src/b.mjs' }, // down
    { ticket: 'w', places: ['remote'], rule: 'x', cause: 'not-picked', line: 'src/a.mjs' }, // a ticket with a waiting run: the run's wait only
  ];
  const free = { local: 0, remote: 2, burst: 0 }, states = { local: 'held', remote: 'free', burst: 'full' };
  const tick = () => recordIdleWaits(db, { free, states, ready });
  tick(); c.t += IDLE_WAIT_MS + 1; tick(); c.t += MIN; tick(); tick();
  const got = idleWaitLog(db);
  assert.deepEqual(got.map(w => w.ticket).sort(), ['r1', 'r4', 'w'].sort(), 'r2 (full) and r3 (held, 0 free) are never counted; each once');
  const one = got.find(w => w.ticket === 'r1');
  assert.equal(one.cause, 'not-picked'); assert.equal(one.line, 'src/a.mjs'); assert.ok(one.waitMs > IDLE_WAIT_MS);
  assert.deepEqual(one.slots.remote, { free: 2, state: 'free', couldHost: true });
  assert.deepEqual(one.slots.local, { free: 0, state: 'held', couldHost: false });
  const wr = got.find(w => w.ticket === 'w');
  assert.equal(wr.run, run); assert.equal(wr.cause, 'run-waits-for-slot'); assert.equal(wr.step, 'build/make');
  assert.equal(idleWaitCauses(got).reduce((n, [, k]) => n + k, 0), 3);
  assert.match(idleWaitLines(got)[0], /cause .* \| step .* \| waited \d+s \| slots .*held/);
});

test('a second clear within the grace of a counted recovery counts no recovery, even from a new process', () => {
  const c = at(), db = open(':memory:', { now: c.now });
  waiting(db, 'a');
  c.t += IDLE_START_MS + IDLE_WAIT_MS + 5 * MIN;
  const on = { local: 1 }, off = { local: 0 };
  for (let i = 0; i < 3; i++) {
    const state = { bootAt: c.t - 10 * MIN }; // each cycle a new process state: only the disk remembers the last recovery
    watchIdleWaits(db, { free: on, state }); watchIdleWaits(db, { free: on, state });
    watchIdleWaits(db, { free: off, state }); c.t += IDLE_CLEAR_MS; watchIdleWaits(db, { free: off, state });
    assert.equal(db.alarmed(IDLE_ALARM).count, 0);
    c.t += MIN;
  }
  const row = db.alarmRows().find(x => x.key === IDLE_ALARM);
  assert.equal(JSON.parse(row.recovered_at ?? '[]').length, 1, 'three clears in a few minutes are one recovery');
});
