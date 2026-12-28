// Heat lowers the local slots, and two long designs can hold every slot it leaves: no proof check and no review could start (a live
// fault: none for over 2 hours, 112 due). While one waits and none works on this machine, ONE may start above the heat limit,
// under the local slots Settings give (src/place.mjs aboveCap). Builds and designs stay under the heat limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { filed } from './fixtures/filed.mjs';
import { roomHere, goOn, hereUse, hereWait, placeRun, seats, aboveCap, HERE_FULL } from '../src/place.mjs';
import { idleWaits, idleText } from '../src/idle-wait.mjs';
import { markSlotWait, scheduled } from '../src/router.mjs';
import { whyView } from '../src/slot-reasons.mjs';
import { markHereWait, clearHereWait } from '../src/here-wait.mjs';
import { remoteOf } from '../adapters/agent/remote.mjs';
import { cellView } from '../src/place.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] }, review = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };
const L = { total: 5, lanes: [{ id: 'x', slots: 5 }], pools: [] };

// 5 slots, 2 of them remote: 3 local. cap: the local slots heat leaves.
function rig(db, cap = 2) {
  const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] });
  const at = { remote, total: 5, L, localCap: cap, heatCap: cap, machine: 5 };
  const start = (id, job = 'build') => { db.upsertTicket({ id, source: 'test', job, repo: 'x' }); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'x', ttl: 60_000, runbook: job === 'build' ? build : review })); return db.run(`${id}#1`); };
  return { remote, at, start };
}
const wait = (db, w, o = {}) => hereWait(hereUse(db, w.at), 'x', o);

for (const cap of [2, 1]) {
  test(`cap ${cap} of 3: ${cap} designs work, a proof check or a review waits: one starts above the heat limit, the second does not`, () => {
    const db = open(':memory:', { now: clock() });
    const w = rig(db, cap);
    for (let i = 0; i < cap; i++) w.start(`d${i}`);
    assert.equal(wait(db, w), null, 'a run that runs only here starts');
    assert.equal(wait(db, w, { check: true }), null, 'a proof check too');
    const chk = w.start('c1', 'review');
    assert.equal(wait(db, w), HERE_FULL, 'one works above the cap: the next waits');
    assert.equal(wait(db, w, { check: true }), HERE_FULL);
    assert.equal(roomHere(db, { ...chk, id: 'other', job: 'review' }, w.at), false);
    assert.equal(roomHere(db, chk, w.at), true, 'the run itself goes on after its own wait');
    assert.equal(goOn(db, { id: 'x#1', ticket: 'x', job: 'review', lane: 'x' }, w.at, () => true), false);
  });
}

test('a build or design stays under the heat limit: the third does not start, and a waiting one is not room', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1');
  db.upsertTicket({ id: 'w', source: 'test', job: 'build', repo: 'x' });
  db.startRun({ id: 'w#1', ticket: 'w', job: 'build', lane: 'x', ttl: 60_000, runbook: build });
  db.setStep('w#1', 'build/make', 'waiting', { until: { kind: 'time', at: 0 } });
  db.moveRun('w#1', ['running'], 'waiting');
  db.kvJson('failedat:w#1', [{ at: 'other', why: 'refused' }]);
  assert.equal(roomHere(db, db.run('w#1'), w.at), false);
  assert.equal(placeRun(db, { id: 'n', source: 'test', job: 'build', repo: 'x' }, { remote: w.remote, total: 5, caps: { local: 2, remote: 2 } }), 'remote');
  const ct = seats(db, { remote: w.remote, total: 5, caps: { local: 2, remote: 0 } });
  assert.equal(ct({ id: 'n', source: 'test', job: 'build', repo: 'x' }), null, 'no remote slot: the build waits');
  assert.equal(ct.above({ id: 'n', job: 'build' }), false);
});

test('with 3 of 3 slots busy, nothing starts above the cap; with Settings giving 1 slot nothing changes; a limit of 0 starts nothing', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1'); w.start('d2');
  assert.equal(wait(db, w), HERE_FULL);
  assert.equal(aboveCap(db, { total: 5, remote: w.remote, localCap: 2 }), false);
  const one = open(':memory:', { now: clock() }), r1 = remoteOf({ cmd: ['runner'], slots: 2, repos: [] });
  one.upsertTicket({ id: 'd', source: 'test', job: 'build', repo: 'x' }); one.startRun({ id: 'd#1', ticket: 'd', job: 'build', lane: 'x', ttl: 60_000, runbook: build });
  assert.equal(hereWait(hereUse(one, { remote: r1, total: 3, L: { ...L, total: 3 }, localCap: 1 }), 'x'), HERE_FULL, 'one slot in Settings');
  const none = open(':memory:', { now: clock() });
  assert.equal(hereWait(hereUse(none, { remote: r1, total: 2, L: { ...L, total: 2 }, localCap: 0 }), 'x'), 'no slot is set for this machine');
  assert.equal(hereWait(hereUse(none, { remote: r1, total: 5, L, localCap: 0 }), 'x'), 'no slot is set for this machine', 'heat leaves none');
});

test('a review goes before a proof check for the one place above the cap; the owner-asked check does not wait for it', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1');
  markHereWait(db, 'reviews');
  assert.match(wait(db, w, { check: true }), /kept for a review that waits/);
  assert.equal(wait(db, w), null, 'the review takes it');
  assert.equal(wait(db, w, { check: false }), null);
  clearHereWait(db, 'reviews');
  assert.equal(wait(db, w, { check: true }), null);
});

test('the start plan places one review above the heat limit and not a second', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1');
  for (const id of ['R-1', 'R-2']) db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', title: id, blockers: [], repo: 'x', lane: 'x' });
  const lanes = { total: 2, lanes: [{ id: 'x', catchAll: true, slots: 5 }], pools: [], spare: 0 };
  const seat = seats(db, { remote: w.remote, total: 5, caps: { local: 2, remote: 2 } });
  const got = scheduled(db, { ...lanes, seat });
  assert.deepEqual(got.picks.map(p => p.ticket.id), ['R-1'], 'one review starts, above the heat limit');
  assert.deepEqual(got.waitingReviews.map(t => t.id), ['R-2']);
});

test('the idle-wait list counts the one slot above the heat limit for a run that runs only here, not for a build', () => {
  const c = { t: 1_000_000 }, db = open(':memory:', { now: () => c.t });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1');
  const work = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] };
  const waits = (id, job) => {
    db.upsertTicket({ id, source: 'test', job, repo: 'x', outcome: 'o' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job, lane: 'x', ttl: 60_000, runbook: work }));
    db.setStep(`${id}#1`, 'build/make', 'waiting', { until: { kind: 'time', at: c.t } });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    markSlotWait(db, `${id}#1`);
  };
  waits('c', 'review'); waits('b', 'build');
  db.kvJson('failedat:b#1', [{ at: 'other', why: 'refused' }]);
  c.t += 5 * 60_000;
  const got = idleWaits(db, { free: { local: 0 }, remote: w.remote, hot: true });
  assert.deepEqual(got.runs.map(r => r.ticket), ['c']);
  assert.deepEqual(got.places, ['local']);
  assert.match(idleText(got, { local: 0 }), /this machine 1 above the heat limit/);
  assert.deepEqual(idleWaits(db, { free: { local: 0 }, remote: w.remote }).runs, [], 'heat is no free slot without the rule');
});

test('the slot view lists the free slot heat cuts as the one a check or review takes', () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, 2);
  w.start('d0'); w.start('d1');
  const view = cellView(db, { remote: w.remote, total: 5 });
  const heat = { local: { settings: 3, total: 2 } }, explain = () => ({ code: 'waits', why: 'x' });
  const local = x => x.free.filter(f => f.kind === 'local');
  assert.equal(local(whyView(db, { view, explain, remote: w.remote, heat, all: [] })).length, 0, 'nothing waits for it');
  markHereWait(db, 'here');
  const got = whyView(db, { view, explain, remote: w.remote, heat, all: [] });
  assert.equal(local(got).length, 1);
  assert.match(local(got)[0].why, /above the heat limit/);
  clearHereWait(db, 'here');
});

// The whole tick: heat holds this machine at 2 of 3 slots for a long time, two builds work, and checks or a review are due.
for (const kind of ['proof-check', 'review']) {
  test(`on a hot machine a tick starts one waiting ${kind} beside two builds, and heat then stops none of the three`, async () => {
    const db = open(':memory:'), file = join(mkdtempSync(join(tmpdir(), 'hot-check-')), 'verdict');
    let n = 0;
    const say = v => { writeFileSync(file, `${v}\n`); const at = Date.now() / 1000 + ++n / 1000; utimesSync(file, at, at); };
    const book = id => ({ id, steps: [{ id: 'go', kind: 'agent', index: `/${id}.md` }] });
    const ctl = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 3 }], slots: 3, runbooks: { build: book('build'), review: book('review'), 'proof-check': book('proof-check') },
      adapters: { agent: { run: () => new Promise(() => {}) } }, code: {}, waits: {}, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs: 3_600_000, heatStopMs: 0 });
    const add = (id, job, o = {}) => { db.upsertTicket({ id, source: 'local', title: id, job, intent: 'open', repo: 'r', blockers: [], labels: [], ...o }); filed(db, id); };
    const running = () => db.runs().filter(r => r.state === 'running').map(r => `${r.ticket} ${r.job}`).sort();
    say('cool'); add('b1', 'build'); add('b2', 'build');
    await ctl.tick();
    assert.deepEqual(running(), ['b1 build', 'b2 build']);
    say('hot'); await ctl.tick();
    assert.equal(db.heat().slots["local"].total, 2, 'heat leaves two slots, and both builds work');
    for (const id of ['o1', 'o2']) {
      if (kind === 'review') add(id, 'review');
      else { db.upsertTicket({ id, source: 'local', title: id, job: 'review', intent: 'open', repo: 'r', blockers: [], labels: [] }); add(`${id}-k`, 'build', { parent: id, intent: 'held' }); db.kvJson(`proofsched:pending:${id}`, { at: 1000, lines: [1] }); }
    }
    await ctl.tick();
    assert.equal(running().filter(r => r.endsWith(kind)).length, 1, `one starts: ${running()}`);
    const now = running();
    for (let i = 0; i < 5; i++) { say('hot'); await ctl.tick(); }
    assert.deepEqual(running(), now, 'all three work on, and no second one starts');
    assert.deepEqual(db.runs().filter(r => r.withdrawn_by).map(r => `${r.ticket} ${r.withdrawn_by}`), [], 'heat stops nothing for it');
  });
}
