// A run placed on the other machine that goes back into work while that machine is held for load (its meter is past the guard) has no
// free place there, though its slots are free: it is placed again by the rule a new pick has, and while it waits the board names the
// machine and why. Seen live, 2026-12-24: it waited more than 11 minutes with a local slot free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { CELL } from '../src/burst.mjs';
import { world } from './fixtures/railway-stand-in.mjs';

const T = id => ({ id, source: 'test', job: 'build', repo: 'x' });
const make = { id: 'make', kind: 'code', run: 'make' };
const build = { id: 'build', steps: [make] };
const remote = remoteOf({ cmd: ['runner'], slots: 4, repos: ['x'] });
const busy = at => ({ host: { cores: 10 }, load: { one: 30 }, memory: { total: 16, free: 8 }, asOf: at, everySec: 15 });

function rig(db, { total = 7, burst = null, localBusy = 0 } = {}) {
  const pushes = [], logs = [], backs = [];
  const code = { make: ctx => { pushes.push(ctx.ticket.id); return { ok: true }; } };
  const agent = { remoteSlots: remote, handBack: async ctx => { backs.push(ctx.run); return true; }, ...(burst && { burst, cells: { tick: async () => {} } }) };
  const lanes = [{ id: 'x', key: 'repo', values: ['x'], slots: total }];
  const ctl = createController(db, { lanes, slots: total, runbooks: { build }, code, adapters: { agent }, remoteMeter: async () => busy(db.now()), log: l => logs.push(l) });
  for (let i = 0; i < localBusy; i++) { // local cells held by running runs
    db.upsertTicket(T(`l${i}`));
    assert.ok(db.startRun({ id: `l${i}#1`, ticket: `l${i}`, job: 'build', lane: 'x', ttl: 600_000, runbook: build }));
  }
  const sentBack = id => { // placed on the other machine, sent back to its build step: no step to wait on
    db.upsertTicket(T(id));
    const r = `${id}#1`;
    assert.ok(db.startRun({ id: r, ticket: id, job: 'build', lane: 'x', ttl: 60_000, runbook: build }));
    assert.ok(db.moveRun(r, ['running'], 'waiting'));
    db.kv(`${PLACE}${r}`, 'remote');
    return r;
  };
  const card = id => explainer(db, layoutOf(lanes, total, []))(db.ticket(id));
  return { ctl, pushes, logs, backs, sentBack, card };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('the other machine is held for load with free slots and this one has a free slot: the run goes on here in the same pass', async () => {
  const db = open(':memory:');
  const w = rig(db);
  const r = w.sentBack('a1');
  await w.ctl.tick();
  assert.deepEqual(w.backs, [r], 'what the other machine pushed was brought in first');
  assert.notEqual(db.kv(`${PLACE}${r}`), 'remote', 'it left the other machine');
  assert.ok(await until(() => w.pushes.includes('a1')), 'the run went on here');
  await w.ctl.settle();
});

test('with no local slot free it takes a Railway cell', async () => {
  const { db, burst } = world();
  db.kv(`${CELL}svc-1`, JSON.stringify({ id: 'svc-1', state: 'up', url: 'svc-1.example.invalid', startedAt: db.now(), upAt: db.now(), idleSince: db.now(), run: null }));
  const w = rig(db, { total: 5, burst, localBusy: 1 }); // 1 local cell of 5 less 4 remote, in use
  const r = w.sentBack('c1');
  await w.ctl.tick();
  assert.equal(db.kv(`${PLACE}${r}`), 'burst:svc-1');
  assert.ok(w.logs.some(l => l.startsWith(`${r} finds no free slot on the other machine`) && l.endsWith('goes burst')), w.logs.join('\n'));
  await w.ctl.settle();
});

test('a run that must wait says on the board that the other machine is held for load', async () => {
  const db = open(':memory:');
  const w = rig(db, { total: 5, localBusy: 1 });
  const r = w.sentBack('b1');
  await w.ctl.tick();
  assert.equal(db.run(r).state, 'waiting');
  assert.equal(db.kv(`${PLACE}${r}`), 'remote');
  assert.match(w.card('b1'), /^waits for the other machine: it is held for load/);
  assert.doesNotMatch(w.card('b1'), /waiting for this machine/);
  assert.deepEqual(w.pushes, []);
});
