// After a hard stop, runs are left `running` with a lapsed claim. They went back at once with no slot check (live, 2026-12-25: 7 runs
// of 1 local slot). Each now passes the same check as an interrupted run: only as many go on here as there are local slots, the
// others wait with their reason, a run placed on the other machine goes on there, and each kept run keeps its saved work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { cellView } from '../src/place.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: [] }), total = 3; // 2 remote cells, 1 local cell
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

function rig() {
  const db = open(':memory:', { now: clock() });
  const started = [], logs = [], open_ = [], saves = [];
  const code = { make: ctx => { started.push(ctx.ticket.id); return new Promise(ok => open_.push(() => ok({ ok: true }))); } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, adapters: { agent: { remoteSlots: remote, save: async ({ run }) => { saves.push(run); return { head: null, files: [], leftOut: [], kept: null, commits: [], whole: true }; } } }, log: l => logs.push(l) });
  // A run cut by a hard stop: still running, its make step running, its claim lapsed. It failed on the other machine, so this
  // machine is the place the rule leaves it.
  const cut = id => {
    db.upsertTicket(T(id));
    const r = `${id}#1`;
    assert.ok(db.startRun({ id: r, ticket: id, job: 'build', lane: 'x', ttl: 5, runbook: build }));
    db.setStep(r, 'build/make', 'running');
    db.kvJson(`failedat:${r}`, [{ at: 'other', why: 'its job was refused' }]);
    return r;
  };
  const finish = async () => { for (let i = 0; i < 3; i++) { open_.splice(0).forEach(f => f()); await ctl.settle(); } };
  return { db, ctl, started, logs, cut, finish, saves };
}

test('7 runs left running after a hard stop with 1 local slot: 1 goes on here, the others wait with a reason', async () => {
  const { db, ctl, started, logs, cut, finish, saves } = rig();
  const runs = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(cut);
  for (let i = 0; i < 20; i++) db.now(); // the claims lapse
  await ctl.tick();
  assert.equal(runs.filter(r => db.run(r).state === 'running').length, 1, 'only one goes on here');
  assert.equal(runs.filter(r => db.run(r).state === 'interrupted').length, 6, 'the others wait in the line');
  assert.equal(cellView(db, { remote, total }).local.filter(Boolean).length, 1);
  assert.ok(logs.some(l => /waits for a free local cell: 1 of 1/.test(l)), logs.join('\n'));
  assert.deepEqual([...new Set(saves)].sort(), runs.slice().sort(), 'the saved work of every cut run is kept');
  assert.ok(await until(() => started.length === 1));
  await finish();
});

test('a cut run placed on the other machine goes on there, with no local cell', async () => {
  const { db, ctl, started, cut, finish } = rig();
  const here = cut('a'), far = cut('f');
  db.kv(`${PLACE}${far}`, 'remote'); db.kvDelete(`failedat:${far}`);
  const more = cut('b');
  for (let i = 0; i < 20; i++) db.now();
  await ctl.tick();
  assert.equal(db.run(far).state, 'running', 'the run of the other machine goes on');
  assert.equal([here, more].filter(r => db.run(r).state === 'running').length, 1, 'one local run goes on');
  assert.ok(await until(() => started.includes('f')));
  await finish();
});

test('a run that waited goes on with its saved cut step once a cell frees', async () => {
  const { db, ctl, started, cut, finish } = rig();
  const a = cut('a'), b = cut('b');
  for (let i = 0; i < 20; i++) db.now();
  await ctl.tick();
  const waiter = [a, b].find(r => db.run(r).state === 'interrupted'), runner = [a, b].find(r => r !== waiter);
  assert.ok(waiter && runner);
  assert.ok(db.moveRun(runner, ['running'], 'done'));
  await ctl.tick();
  assert.equal(db.run(waiter).state, 'running');
  assert.ok(await until(() => started.includes(waiter.split('#')[0])), 'its work starts again');
  await finish();
});
