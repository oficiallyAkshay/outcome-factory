// With the local slots at 0, a run that began here and goes back into work moved nowhere and waited for ever. It is now placed again
// by the rule a new pick has (the other machine, then a Railway cell); its work is saved on its branch first, and a failed save keeps
// it here with words on the board. A ticket that must run on this Mac stays, and the board says that no local slot is set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { remoteOf, PLACE, STAYWHY } from '../adapters/agent/remote.mjs';
import { recordNeed } from '../src/needs.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const push = { id: 'push', kind: 'code', run: 'push' };
const build = { id: 'build', steps: [make, push] };
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['x'] }); // 2 remote cells; the total less 2 are local

function rig(db, handOff, total = 2, has = {}) {
  const pushes = [], logs = [], saved = [];
  const code = { make: () => ({ ok: true }), push: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const agent = { remoteSlots: { ...remote, has: { ...remote.has, ...has } }, handOff: async ({ run }) => { saved.push(run); return handOff(run); } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: total }], slots: total, runbooks: { build }, code, adapters: { agent }, log: l => logs.push(l) });
  const waiting = id => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    const r = `${id}#1`;
    db.setStep(r, 'build/make', 'done', { status: 'done' });
    db.setStep(r, 'build/push', 'waiting', { retryAt: db.now() + 5, tries: 0, faults: 1, kind: 'transient', error: 'cannot lock ref', until: { kind: 'time', at: db.now() + 5 } });
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    for (let i = 0; i < 20; i++) db.now();
    return r;
  };
  return { ctl, pushes, logs, saved, waiting };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('with no local slot a run placed here and sent back to work goes on on another machine, its work saved first', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => true);
  const r = w.waiting('a1');
  await w.ctl.tick();
  assert.deepEqual(w.saved, [r], 'its work was saved on its branch before the move');
  assert.equal(db.kv(`${PLACE}${r}`), 'remote');
  assert.ok(await until(() => w.pushes.includes('a1')), 'the run went on');
  assert.ok(w.logs.some(l => l.startsWith(`${r} has no local cell: its work is on its branch and it goes remote`)), w.logs.join('\n'));
  await w.ctl.settle();
});

test('a run whose step here named a need moves to the machine that has it, its work saved first, also while a local slot is free', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => true, 4, { other: ['gpu'] });
  const r = w.waiting('a1');
  db.kv(`${STAYWHY}${r}`, 'it stays on this machine');
  recordNeed(db, 'a1', ['gpu'], { why: 'it draws', step: 'build/push' });
  await w.ctl.tick();
  assert.deepEqual(w.saved, [r]);
  assert.equal(db.kv(`${PLACE}${r}`), 'remote');
  await w.ctl.settle();
});

test('a run that needs a thing no machine has waits, raises no local-slot alarm, and leaves the local slot to the next ticket', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => true, 3); // 1 local cell
  const r = w.waiting('a1');
  recordNeed(db, 'a1', ['gpu'], { why: 'it draws', step: 'build/push' });
  db.setStep(r, 'build/push', 'waiting', { kind: 'transient', remote: true, error: 'the step needs gpu', until: { kind: 'time', at: db.now() } }); // as the step leaves it (adapters/agent/cli.mjs)
  db.upsertTicket({ ...T('n1'), outcome: 'o1', labels: ['needs:signed-in-browser'] });
  for (let i = 0; i < 3; i++) await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(w.saved, []);
  assert.deepEqual(db.alarms().filter(a => a.ticket === 'a1'), []);
  assert.ok(await until(() => w.pushes.includes('n1')), w.logs.join('\n'));
  await w.ctl.settle();
});

test('a failed save keeps the run here, and the board says why', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => { throw new Error('push refused: the branch is protected'); });
  const r = w.waiting('b1');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.equal(db.kv(`${PLACE}${r}`), null);
  const said = db.alarms().find(a => a.key === `handoff:${r}`);
  assert.ok(said && /could not be saved/.test(said.text) && /push refused/.test(said.text), JSON.stringify(db.alarms()));
  assert.equal(said.ticket, 'b1');
});

test('a ticket marked for this Mac stays, and the board says it waits for a local slot and that none is set', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => true);
  const r = w.waiting('c1');
  recordNeed(db, 'c1', ['signed-in-browser'], { why: 'its job runner refused the step' });
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(w.saved, [], 'nothing was moved or saved');
  const said = db.alarms().find(a => a.key === `nolocal:${r}`);
  assert.ok(said && /waits for a local slot/.test(said.text) && /must run on this Mac/.test(said.text) && /no local slot is set \(0 of 0\)/.test(said.text), JSON.stringify(db.alarms()));
});

test('a ticket marked for this Mac that waits behind a busy local slot is no alarm: the slot frees by itself', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => true, 3); // 1 local cell
  db.upsertTicket(T('h1'));
  assert.ok(db.startRun({ id: 'h1#1', ticket: 'h1', job: 'build', lane: 'x', ttl: 60_000, runbook: build })); // holds the one local cell
  const r = w.waiting('c1');
  recordNeed(db, 'c1', ['signed-in-browser'], { why: 'its job runner refused the step' });
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.deepEqual(db.alarms().filter(a => a.key.startsWith('nolocal:')), [], JSON.stringify(db.alarms()));
});

test('files the outbound screen stops keep the run here with a log line and no alarm, and clear an old alarm', async () => {
  const db = open(':memory:', { now: clock() });
  const w = rig(db, () => { throw Object.assign(new Error('1 edited file(s) hold text the outbound screen stops, so they stay on this machine'), { stays: true }); });
  const r = w.waiting('c1');
  db.alarm({ key: `handoff:${r}`, ticket: 'c1', text: 'old' });
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.equal(db.kv(`${PLACE}${r}`), null);
  assert.equal(db.alarms().some(a => a.key === `handoff:${r}`), false, JSON.stringify(db.alarms()));
  assert.ok(w.logs.some(l => l.startsWith(`${r} stays: 1 edited file(s)`)), w.logs.join('\n'));
});

test('a long worktree path never cuts the reason off the handoff alarm', async () => {
  const db = open(':memory:', { now: clock() });
  const path = `/home/x/.of/board/wt/engine/${'d'.repeat(120)}`;
  const w = rig(db, () => { throw new Error(`the worktree ${path} was kept: branch of/t1 could not be saved (push refused: remote rejected the update)`); });
  const r = w.waiting('d1');
  await w.ctl.tick();
  const said = db.alarms().find(a => a.key === `handoff:${r}`);
  assert.ok(said && /remote rejected the update/.test(said.text), JSON.stringify(db.alarms()));
  assert.ok(!said.text.includes(path), 'the path is not repeated in the alarm');
});

test('a network outage while saving keeps the run here with no alarm, in any of git words for it, and clears an old alarm', async () => {
  for (const words of [
    'Could not resolve host: example.test',
    "Failed to connect to example.test port 443 after 21993 ms: Couldn't connect to server",
  ]) {
    const db = open(':memory:', { now: clock() });
    const w = rig(db, () => { throw new Error(`the worktree /w was kept: branch of/t1 could not be saved (push refused: fatal: unable to access 'https://example.test/r.git/': ${words})`); });
    const r = w.waiting('e1');
    db.alarm({ key: `handoff:${r}`, ticket: 'e1', text: 'old' });
    await w.ctl.tick();
    assert.equal(db.run(r).state, 'waiting');
    assert.equal(db.alarms().find(a => a.key === `handoff:${r}`), undefined, words);
  }
});
