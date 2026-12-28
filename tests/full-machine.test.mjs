// A job service at capacity is a full machine, not one that is down (adapters/agent/cells.mjs farLost): a 30-second hold, no
// outage, no alarm. And the one short line beside each free slot (src/slot-reasons.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { explainer } from '../src/router.mjs';
import { seats, cellView, farLost } from '../src/place.mjs';
import { whyView, whyText } from '../src/slot-reasons.mjs';
import { remoteOf, PLACE, DOWN, DOWN_WHY } from '../adapters/agent/remote.mjs';

const clock = { t: 1_800_000_000_000 };
const mk = () => open(':memory:', { now: () => clock.t });
const T = (id, over = {}) => ({ id, title: `Ticket ${id}`, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...over });
const far = remoteOf({ cmd: ['runner'], slots: 4, repos: ['x'] });
const L = layoutOf([{ id: 'x', key: 'repo', values: ['x'], slots: 6 }], 6, []);
const view = (db, remote = far) => cellView(db, { remote, total: 6 });
const why = (db, remote = far) => {
  const explain = explainer(db, L, { seat: () => seats(db, { remote, total: 6 }), remote });
  return whyView(db, { view: view(db, remote), explain: explain.explain, remote });
};
const said = reason => Object.assign(new Error(`the other machine took no job, so it runs here: ${reason}`), { remoteDown: true, reason });
const AT_CAPACITY = '[cell] the job service is at capacity: at capacity';
const refuse = (db, reason = AT_CAPACITY, run = 'H1#1') => {
  if (!db.run(run)) { db.upsertTicket(T('H1')); db.startRun({ id: run, ticket: 'H1', job: 'build' }); }
  db.kv(`${PLACE}${run}`, 'remote');
  return farLost(db, run, said(reason), 300);
};
const alarms = db => db.alarms().filter(a => a.key === 'engine:remote-down');

test('at capacity holds the other machine for 30 seconds, counts no outage and raises no alarm', () => {
  const db = mk(), t0 = clock.t;
  for (let i = 0; i < 40; i++) {
    clock.t = t0 + i * 30_000; // 20 minutes of refusals
    refuse(db);
    assert.equal(Number(db.kv(DOWN)), clock.t + 30_000);
  }
  assert.equal(db.kv('remote:out'), null);
  assert.equal(alarms(db).length, 0);
  assert.match(db.kv(DOWN_WHY), /^full: the job service is at capacity; tried again in 30 s$/);
  clock.t = t0;
});

test('a machine that is restarting or does not answer is still held for downSec, and an at-capacity answer does not shorten that hold', () => {
  for (const reason of ['the job service is restarting', 'the job service is unreachable (ECONNREFUSED)']) {
    const db = mk();
    refuse(db, reason);
    assert.equal(Number(db.kv(DOWN)), clock.t + 300_000, reason);
    refuse(db);
    assert.equal(Number(db.kv(DOWN)), clock.t + 300_000, reason);
    assert.equal(view(db).remoteFull, undefined);
    assert.equal(db.kv(DOWN_WHY), reason);
  }
});

test('beside a free slot of a full machine: full, and when it is tried again', () => {
  const db = mk();
  db.upsertTicket(T('A-1'));
  refuse(db);
  const got = why(db).free.filter(f => f.kind === 'remote');
  assert.equal(got.length, 4);
  for (const f of got) assert.equal(f.why, 'Full: the job service is at capacity. Tries again in 30 seconds.');
});

test('the full words go with their hold: a longer hold that follows reads as down', () => {
  const db = mk();
  refuse(db);
  assert.equal(view(db).remoteFull, 'the job service is at capacity');
  refuse(db, 'the job service is restarting');
  assert.equal(view(db).remoteFull, undefined);
  assert.match(why(db).free.find(f => f.kind === 'remote').why, /^the other machine takes no new run until .*restarting$/);
});

test('this machine, kept for work that can run nowhere else, says so with or without ready tickets; another place says no ticket is ready', () => {
  const db = mk();
  const local = got => got.free.filter(f => f.kind === 'local'), other = got => got.free.filter(f => f.kind === 'remote');
  let got = why(db);
  assert.ok(local(got).length && other(got).length);
  for (const f of local(got)) assert.equal(f.why, 'Free: No this-mac-only tickets waiting');
  for (const f of other(got)) assert.equal(f.why, 'Free: No ticket is ready to start');
  db.upsertTicket(T('A-1'));
  for (const f of local(why(db))) assert.equal(f.why, 'Free: No this-mac-only tickets waiting');
  // With no remote slots this machine takes every run.
  for (const f of why(mk(), null).free) assert.equal(f.why, 'Free: No ticket is ready to start');
});

test('ready tickets that cannot run there are counted, and the counts of all waiting tickets stay in counts and in slots why', () => {
  const db = mk();
  const onlyHere = id => {
    db.upsertTicket(T(id));
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
    db.kvJson(`failedat:${id}#1`, [{ at: 'other', why: 'it needs a screen' }]);
    db.setStep(`${id}#1`, 'build/make', 'waiting', { kind: 'transient', remote: true, error: 'x', retryAt: clock.t - 1, until: { kind: 'time', at: clock.t - 1 } });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  };
  onlyHere('A-1');
  const remote = got => got.free.find(f => f.kind === 'remote');
  assert.equal(remote(why(db)).why, 'Free: The one ready ticket cannot run here');
  onlyHere('A-2'); onlyHere('A-3');
  db.upsertTicket(T('B-1', { blockers: ['A-1'] }));
  const got = why(db), f = remote(got);
  assert.equal(f.why, 'Free: None of the 3 ready tickets can run here');
  assert.equal(f.code, 'none-may-run-here');
  assert.equal(f.counts.blocked, 1);
  assert.match(whyText(got), /free remote: none-may-run-here: Free: None of the 3 ready tickets can run here\n  waiting: .*1 wait on a blocker/);
});

// The job service's own words (cell/receiver/index.mjs), as the job command relays them.
const full = list => `${AT_CAPACITY}: 4 of 4 slots busy [${list}]`;
const running = (db, ticket) => { db.upsertTicket(T(ticket)); db.startRun({ id: `${ticket}#1`, ticket, job: 'build' }); db.kv(`${PLACE}${ticket}#1`, 'remote'); };

test('the slot and the card say how many slots are busy, which jobs hold them and for how long', () => {
  const db = mk();
  running(db, 'T-8'); running(db, 'T-9');
  refuse(db, full('of:T-8 740s, of:T-9 30s stopping'));
  const words = '4 of 4 slots busy (T-8 for 12 min, T-9 for under 1 min, stopping)';
  assert.equal(why(db).free.find(f => f.kind === 'remote').why, `Full: ${words}. Tries again in 30 seconds.`);
  assert.equal(db.kv(DOWN_WHY), `full: ${words}; tried again in 30 s`);
});

test('a job the engine does not count as running there is said: a waiting run, the refused run itself, and a job with no ticket', () => {
  const db = mk();
  running(db, 'T-8'); running(db, 'T-9');
  db.moveRun('T-9#1', ['running'], 'waiting'); // it keeps its place there and holds no slot here
  refuse(db, full('of:T-8 60s, of:T-9 60s, of:H1 60s, sweeper 60s, of:T-7 60s'));
  assert.equal(view(db).remoteFull, '4 of 4 slots busy (T-8 for 1 min, T-9 for 1 min, H1 for 1 min, a job of sweeper for 1 min, 1 more); the engine does not count T-9, H1, T-7 as running there');
});

test('a list cut off on the way still gives the counts', () => {
  const db = mk();
  refuse(db, `${AT_CAPACITY}: 4 of 4 slots busy [of:T-8 74`);
  assert.equal(view(db).remoteFull, '4 of 4 slots busy');
});
