// A free remote slot is kept only for a waiting run that may take it (src/controller.mjs `lacking`): runs kept for this machine hold
// none. Live, 2026-12-23: nine waiting runs that run only here kept both slots of the other machine empty from every new build.
import { recordNeed } from '../src/needs.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { keepHere } from '../adapters/agent/cells.mjs';
import { world } from './fixtures/railway-stand-in.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, more = {}) => ({ id, source: 'test', job: 'build', repo: 'x', outcome: 'o1', ...more });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }), total = 3; // 2 remote cells, 1 local cell
const age = db => { for (let i = 0; i < 20; i++) db.now(); };

function rig(db, guard, said = []) {
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, guard, adapters: { agent: { remoteSlots: remote } }, log: m => said.push(m) });
  const waiting = (id, here) => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() + 5 }, remote: true });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
    if (here) recordNeed(db, id, ['signed-in-browser'], { why: 'its step needs the Mac screen' });
    return `${id}#1`;
  };
  const holder = (id, where) => {
    db.upsertTicket(T(id));
    recordNeed(db, id, ['signed-in-browser'], { why: 'a step needs the Mac screen' });
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    if (where === 'remote') { db.kv(`${PLACE}${id}#1`, 'remote'); db.kvDelete(`need:${id}`); }
    return `${id}#1`;
  };
  return { ctl, waiting, holder };
}

test('nine waiting runs that run only here keep no remote slot from a new build', async () => {
  const db = open(':memory:', { now: clock() });
  const said = [];
  const w = rig(db, null, said);
  w.holder('h1');
  const ids = Array.from({ length: 9 }, (_, i) => w.waiting(`w${i}`, true));
  db.upsertTicket(T('n1'));
  age(db);
  await w.ctl.tick();
  assert.equal(db.runsOf('n1').length, 1, 'the new build started');
  assert.equal(db.kv(`${PLACE}${db.runsOf('n1')[0].id}`), 'remote', 'on the other machine');
  assert.ok(ids.every(id => db.run(id).state === 'waiting'));
  assert.ok(!said.some(m => m.includes('leaves a free remote slot')));
});

function burstRig(said = [], cellUp = true) {
  const { db, burst, tick: later } = world();
  const ends = [];
  const cellsFake = { tick: async d => { if (cellUp) d.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: d.now(), upAt: d.now(), idleSince: d.now(), run: null })); } };
  const guard = () => { for (const r of ends.splice(0)) assert.ok(db.moveRun(r, ['running'], 'cancelled')); return null; };
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }], slots: total, runbooks: { build }, code, guard, adapters: { agent: { remoteSlots: remote, burst, cells: cellsFake } }, log: m => said.push(m) });
  db.upsertTicket({ id: 'H', source: 'test', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  const holder = (id, where) => {
    db.upsertTicket(T(id, { parent: 'H', outcome: 'H', intent: 'open', blockers: [] }));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 60_000, runbook: build }));
    if (where === 'remote') db.kv(`${PLACE}${id}#1`, 'remote'); else recordNeed(db, id, ['signed-in-browser'], { why: 'a step needs the Mac screen' });
    return `${id}#1`;
  };
  return { db, ctl, ends, holder, later };
}

test('a waiting run that may take the remote slot gets it, and the new build takes a free Railway cell', async () => {
  const said = [];
  const { db, ctl, ends, holder } = burstRig(said);
  holder('h1');
  const r1 = holder('r1', 'remote');
  holder('r2', 'remote');
  // A waiting run whose job the other machine did not take: it may go there, and the machine total is full.
  db.upsertTicket(T('w1', { parent: 'H', outcome: 'H', intent: 'open', blockers: [] }));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'side', ttl: 60_000, runbook: build }));
  db.setStep('w1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('w1#1', 'build/push', 'waiting', { until: { kind: 'time', at: db.now() - 1 }, remote: true });
  assert.ok(db.moveRun('w1#1', ['running'], 'waiting'));
  db.upsertTicket(T('n1', { parent: 'H', outcome: 'H', intent: 'open', blockers: [] }));
  ends.push(r1);
  await ctl.tick();
  assert.equal(db.run('w1#1').state, 'waiting', 'the slot stays for the waiting run this tick');
  const n = db.runsOf('n1');
  assert.equal(n.length, 1);
  assert.equal(db.kv(`${PLACE}${n[0].id}`), 'burst:svc-1', 'the new build took the Railway cell');
  assert.ok(!said.some(m => m.includes('n1 leaves a free remote slot')));
  await ctl.tick();
  assert.equal(db.run('w1#1').state, 'running', 'the waiting run has the slot on the next tick');
});

test('the leave-it line comes once for a ticket and state', async () => {
  const said = [];
  const { db, ctl, ends, holder } = burstRig(said, false);
  holder('h1');
  const r1 = holder('r1', 'remote');
  holder('r2', 'remote');
  const tix = { parent: 'H', outcome: 'H', intent: 'open', blockers: [] };
  db.upsertTicket(T('w1', tix));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'side', ttl: 60_000, runbook: build }));
  db.setStep('w1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('w1#1', 'build/push', 'waiting', { until: { kind: 'time', at: db.now() - 1 }, remote: true });
  assert.ok(db.moveRun('w1#1', ['running'], 'waiting'));
  db.upsertTicket(T('n1', tix));
  ends.push(r1);
  await ctl.tick();
  await ctl.tick();
  assert.equal(said.filter(m => m.includes('n1 leaves a free remote slot')).length, 1);
});

test('a pick that waited longer than a resumed run starts before it', async () => {
  const said = [];
  const { db, ctl, ends, holder } = burstRig(said, false);
  holder('h1');
  const r1 = holder('r1', 'remote');
  const r2 = holder('r2', 'remote');
  const tix = { parent: 'H', outcome: 'H', intent: 'open', blockers: [] };
  const resumed = id => {
    db.upsertTicket(T(id, tix));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() - 1 }, remote: true });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
  };
  resumed('w1');
  db.upsertTicket(T('n1', tix));
  ends.push(r1);
  await ctl.tick(); // n1 leaves the slot to w1 once: its own wait begins
  assert.ok(db.kv('pickwait:n1') !== null, 'the pick has its own wait');
  await ctl.tick();
  resumed('w2'); // a younger resumed run keeps coming
  ends.push(r2);
  await ctl.tick();
  assert.equal(db.runsOf('n1').length, 1, 'the older pick started within one free slot');
});

// Live, 2026-12-25 and 12-27: a pick was marked as waiting only when it first left a slot, so every run that lacked a slot by then
// went before it, one free slot after another. Its wait begins when it is first picked with no slot to take.
test('a pick that found no free slot goes before runs that came to wait after it', async () => {
  const said = [];
  const { db, ctl, ends, holder, later } = burstRig(said, false);
  holder('h1');
  const r1 = holder('r1', 'remote');
  holder('r2', 'remote');
  const tix = { parent: 'H', outcome: 'H', intent: 'open', blockers: [] };
  db.upsertTicket(T('n1', tix));
  await ctl.tick(); // every slot is full: n1 waits from now
  later(5000);
  const resumed = id => {
    db.upsertTicket(T(id, tix));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 60_000, runbook: build }));
    db.setStep(`${id}#1`, 'build/make', 'done', { status: 'done' });
    db.setStep(`${id}#1`, 'build/push', 'waiting', { until: { kind: 'time', at: db.now() - 1 }, remote: true });
    assert.ok(db.moveRun(`${id}#1`, ['running'], 'waiting'));
  };
  resumed('w1');
  resumed('w2');
  await ctl.tick();
  ends.push(r1);
  await ctl.tick();
  assert.equal(db.runsOf('n1').length, 1, 'the older pick took the first free slot');
});

// Live, 2026-12-25: a waiting run kept for this Mac whose own stream is full cannot use a free local slot, yet it held the slot from
// the front ticket of another stream for two hours. A slot is left only to a run that would go on in it.
test('a free local slot is not left to a waiting run whose own stream is full', async () => {
  const db = open(':memory:', { now: clock() });
  const said = [], ends = [];
  const guard = () => { for (const r of ends.splice(0)) assert.ok(db.moveRun(r, ['running'], 'cancelled')); return null; };
  const code = { make: () => ({ ok: true }), push: () => ({ ok: true }) };
  const ctl = createController(db, { lanes: [{ id: 'a', key: 'repo', values: ['a'], slots: 1 }, { id: 'b', key: 'repo', values: ['b'], slots: 3 }], slots: 4, runbooks: { build }, code, guard, adapters: { agent: { remoteSlots: remote } }, log: m => said.push(m) });
  const running = (id, repo, lane) => { db.upsertTicket(T(id, { repo })); assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane, ttl: 60_000, runbook: build })); return `${id}#1`; };
  running('h1', 'a', 'a');
  const h2 = running('h2', 'b', 'b');
  db.upsertTicket(T('w1', { repo: 'a', outcome: 'o3' }));
  assert.ok(db.startRun({ id: 'w1#1', ticket: 'w1', job: 'build', lane: 'a', ttl: 60_000, runbook: build }));
  db.setStep('w1#1', 'build/make', 'done', { status: 'done' });
  db.setStep('w1#1', 'build/push', 'waiting', { until: { kind: 'time', at: db.now() - 1 }, remote: true });
  assert.ok(db.moveRun('w1#1', ['running'], 'waiting'));
  db.kv(`${PLACE}w1#1`, 'remote');
  keepHere(db, 'w1#1', 'its step rewrites its branch');
  db.upsertTicket(T('n1', { repo: 'b', outcome: 'o2' }));
  age(db);
  ends.push(h2); // the slot frees after the walk
  await ctl.tick();
  assert.equal(db.run('w1#1').state, 'waiting', 'the run of the full stream still waits');
  assert.equal(db.runsOf('n1').length, 1, 'the new pick started: ' + said.join(' / '));
  assert.ok(!said.some(m => m.includes('n1 leaves a free')));
});
