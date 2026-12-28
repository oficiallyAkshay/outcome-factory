// A run the engine stops for a blocker, a blocked outcome above it, a stop sign or the pause writes a `stopped` entry on its
// ticket with the reason and the time, and the ticket's API data carries it as `stopped` until a new run starts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', intent: 'open', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', intent: 'open', parent, outcome: parent, repo: 'x', ...o });
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

// A-1 runs under outcome A; the change applied by `stop` withdraws it. Returns the run id and the db.
async function stopOne(stop) {
  const db = open(':memory:', { now: clock() });
  goal(db, 'A', { repo: 'x' }); kid(db, 'A-1', 'A');
  goal(db, 'B', { repo: 'y' }); kid(db, 'B-1', 'B', { repo: 'y', intent: 'held' });
  const held = new Map();
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks, code, adapters: { agent: { finish: async () => {} } } });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('A-1')));
  const run = db.runsOf('A-1')[0].id;
  stop(db, ctl);
  await ctl.tick();
  assert.equal(db.run(run).state, 'cancelling');
  for (const f of held.values()) f();
  await ctl.settle();
  return { db, run, ctl };
}

const stopEntry = db => db.entries('A-1', 'stopped').map(e => ({ ...e.body, at: typeof e.at }));

test('a run stopped for a blocker records the blocker id and the time', async () => {
  const { db, run } = await stopOne(db => kid(db, 'A-1', 'A', { blockers: ['B-1'] }));
  assert.deepEqual(stopEntry(db), [{ run, reason: 'blocker', on: ['B-1'], at: 'number' }]);
});

test('a run stopped for a blocked outcome above it records the outcome and its blocker', async () => {
  const { db, run } = await stopOne(db => goal(db, 'A', { repo: 'x', blockers: ['B-1'] }));
  assert.deepEqual(stopEntry(db), [{ run, reason: 'outcome', outcome: 'A', on: ['B-1'], at: 'number' }]);
});

test('a run stopped for a stop sign records the sign\'s outcome id', async () => {
  const { db, run } = await stopOne(db => db.upsertTicket({ id: 'A', source: 'test', intent: 'held', signed: true }));
  assert.deepEqual(stopEntry(db), [{ run, reason: 'sign', on: ['A'], at: 'number' }]);
});

test('a run stopped for the engine pause records pause', async () => {
  const { db, run } = await stopOne((db, ctl) => ctl.configure({ paused: true }));
  assert.deepEqual(stopEntry(db), [{ run, reason: 'pause', on: [], at: 'number' }]);
});

test('a run the tracker stops shows no engine stop on the card', async () => {
  const db = open(':memory:', { now: clock() });
  goal(db, 'A', { repo: 'x' }); kid(db, 'A-1', 'A');
  const held = new Map();
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks, code, adapters: { agent: { finish: async () => {} } } });
  await ctl.tick();
  assert.ok(await until(() => held.has('A-1')));
  db.setIntent('A-1', 'cancelled'); // the tracker stops it: a stop of its own, no engine entry
  await ctl.tick();
  for (const f of held.values()) f();
  await ctl.settle();
  // The cut is written for the count of unsaved stops (src/stops-unsaved.mjs); the card shows none of it.
  assert.deepEqual(db.entries('A-1', 'stopped').map(e => e.body.reason), ['cancel']);
  assert.equal(db.stops().size, 0);
});

test('the ticket API serves the stop, with no failure or retry count, until a new run starts', async () => {
  const { db, run } = await stopOne(db => db.upsertTicket({ id: 'A', source: 'test', intent: 'held', signed: true }));
  const api = createApi(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1 });
  const srv = api.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const t = await (await fetch(`${base}/api/tickets/A-1`)).json();
    assert.equal(t.stage, 'ready', 'a stopped run is no failure: the ticket is ready again');
    assert.deepEqual(Object.keys(t.stopped).sort(), ['at', 'on', 'reason', 'run']);
    assert.deepEqual({ ...t.stopped, at: typeof t.stopped.at }, { run, reason: 'sign', on: ['A'], at: 'number' });
    const list = await (await fetch(`${base}/api/tickets`)).json();
    assert.equal(list.find(x => x.id === 'A-1').stopped.reason, 'sign');
    assert.equal(list.find(x => x.id === 'A').stopped, null);
    db.startRun({ id: 'A-1#2', ticket: 'A-1', job: 'build' });
    const again = await (await fetch(`${base}/api/tickets/A-1`)).json();
    assert.equal(again.stopped, null, 'a new run clears it');
  } finally { srv.close(); }
});

// A run saved whole earlier (a moot wait) and resumed under its own id, then stopped again: the same work gives the same save, and the
// save after the new stop is still written (src/stops-unsaved.mjs counts a stop with no whole save after it).
for (const [name, stop, reason] of [
  ['a blocker above it', db => kid(db, 'A-1', 'A', { blockers: ['B-1'] }), 'blocker'],
  ['a blocked outcome above it', db => goal(db, 'A', { repo: 'x', blockers: ['B-1'] }), 'outcome'],
]) test(`a run saved and resumed, then stopped for ${name}, gets a whole save after the stop`, async () => {
  const db = open(':memory:', { now: clock() });
  goal(db, 'A', { repo: 'x' }); kid(db, 'A-1', 'A');
  goal(db, 'B', { repo: 'y' }); kid(db, 'B-1', 'B', { repo: 'y', intent: 'held' });
  const held = new Map();
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const same = { head: 'abc', files: ['a.txt'], leftOut: [], kept: null, commits: ['abc'], whole: true };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks, code, adapters: { agent: { finish: async () => same } } });
  await ctl.tick();
  assert.ok(await until(() => held.has('A-1')));
  const run = db.runsOf('A-1')[0].id;
  // the earlier save of the same work, before the stop
  db.addEntry({ ticket: 'A-1', kind: 'saved', key: `saved:${run}:1`, body: { run, cause: 'moot-wait', ...same } });
  db.kv(`savedSig:${run}`, JSON.stringify([same.head, same.files, same.leftOut, null, true]));
  stop(db);
  await ctl.tick();
  for (const f of held.values()) f();
  await ctl.settle();
  await ctl.tick(); // the sweep
  await ctl.settle();
  const cut = db.entries('A-1', 'stopped').find(e => e.body.run === run);
  assert.equal(cut.body.reason, reason);
  assert.ok(db.entries('A-1', 'saved').some(e => e.body.run === run && e.body.whole === true && e.at >= cut.at), 'a whole save follows the stop');
});
