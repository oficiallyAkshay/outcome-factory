// The engine applies a new order at once: a wait between outcomes or a move of an outcome's place stops, resumes and
// starts running work to match, within one tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const clock = () => { let t = 1000; return () => ++t; };
const T = (id, outcome, o = {}) => ({ id, source: 'test', job: 'build', outcome, repo: 'x', ...o });
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const lane = (o = {}) => ({ id: 'x', key: 'repo', values: ['x'], slots: 1, ...o });

// A build step that holds until the test lets it end; finish records how each run's worktree was closed.
function rig(db, o = {}) {
  const held = new Map(), closed = [];
  const code = { ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }) };
  const adapters = { agent: { finish: async ({ run, done }) => { closed.push({ run, done }); } } };
  const ctl = createController(db, { lanes: [lane(o.lane)], slots: 1, runbooks, code, adapters, ...o.cfg });
  const free = async () => { for (const f of held.values()) f(); held.clear(); await ctl.settle(); };
  const running = () => db.runsIn('running').map(r => r.ticket).sort();
  return { ctl, held, closed, free, running };
}
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

test('a running build whose outcome must now wait stops, keeps its work, and resumes when its turn comes', async () => {
  const db = open(':memory:', { now: clock() });
  // An outcome is the parent of its tickets: a blocker on it holds every ticket under it.
  db.upsertTicket({ id: 'a', source: 'test', repo: 'x' }); db.upsertTicket({ id: 'b', source: 'test', repo: 'x' });
  db.upsertTicket(T('dep', undefined, { parent: 'a' })); db.upsertTicket(T('w', undefined, { parent: 'b' }));
  db.placeOutcome('b', { order: 0 }); db.placeOutcome('a', { order: 1 });
  const { ctl, held, closed, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('w')), 'the build of w has begun');
  const first = db.runsIn('running')[0].id;
  db.upsertTicket({ id: 'b', source: 'test', blockers: ['dep'] }); // outcome b now waits on dep
  await ctl.tick();
  assert.equal(db.run(first).state, 'cancelling', 'the build of an outcome that must now wait is told to stop');
  assert.equal(db.run(first).end_reason, 'withdrawn');
  assert.deepEqual(running(), ['dep'], 'the blocker takes the slot in the same tick');
  assert.ok(await until(() => held.has('w') && held.has('dep')));
  held.get('w')(); held.delete('w');
  assert.ok(await until(() => db.run(first).state === 'cancelled'));
  assert.equal(db.run(first).state, 'cancelled');
  assert.deepEqual(closed.find(c => c.run === first), { run: first, done: false }, 'its worktree closes as not done, so its branch and commits stay');
  assert.equal(db.ticket('w').stage, 'ready', 'a withdrawn build is no stop');
  for (let i = 0; i < 10 && db.ticket('w').stage !== 'done'; i++) { await free(); await ctl.tick(); await until(() => held.size || !db.runsIn('running').length, 500); }
  assert.equal(db.ticket('dep').stage, 'done');
  assert.equal(db.ticket('w').stage, 'done', 'w runs again by itself once its blocker is done');
});

test('a higher place takes the slot: the lowest running build stops and runs again later; equal work never swaps', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'b'));
  const { ctl, held, free, running } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('low')));
  db.upsertTicket(T('peer', 'b'));
  await ctl.tick();
  assert.deepEqual(running(), ['low'], 'equal work arriving never stops a running build');
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  await ctl.tick();
  assert.deepEqual(running(), ['high'], 'the higher place starts in the same tick; the lowest build stops');
  assert.equal(db.runsOf('low')[0].state, 'cancelling');
  for (let i = 0; i < 20 && ['low', 'high', 'peer'].some(t => db.ticket(t).stage !== 'done'); i++) { await free(); await ctl.tick(); await until(() => held.size || !db.runsIn('running').length, 500); }
  for (const t of ['high', 'low', 'peer']) assert.equal(db.ticket(t).stage, 'done', `${t} reaches Done`);
});

test('a build with a pull request waiting to merge goes on when the order changes', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('merging', 'b'));
  const { ctl, held, free } = rig(db);
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.has('merging')));
  const run = db.runsIn('running')[0].id;
  db.meta(`pr:${run}`, 7);
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  db.upsertTicket(T('dep', 'c')); db.upsertTicket({ id: 'b', source: 'test', repo: 'x', blockers: ['dep'] }); // an outcome is placed by its own repo label
  await ctl.tick();
  assert.equal(db.run(run).state, 'running', 'its pull request still merges');
  await free();
  assert.equal(db.ticket('merging').stage, 'done');
});

test('an undo of a new place is the same write in reverse and restores the same running set', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('one', 'a')); db.upsertTicket(T('two', 'b'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  const { ctl, held, free, running } = rig(db);
  await ctl.tick();
  assert.ok(await until(() => held.has('one')));
  const before = running();
  db.placeOutcome('a', { order: 2 }); // the move
  await ctl.tick();
  assert.deepEqual(running(), ['two']);
  assert.ok(await until(() => held.has('two')));
  held.get('one')(); held.delete('one');
  assert.ok(await until(() => db.runsOf('one')[0].state === 'cancelled'), 'the moved build has stopped');
  db.placeOutcome('a', { order: 0 }); // the undo
  await ctl.tick();
  assert.deepEqual(running(), before, 'the undo restores the running set');
  await free();
});

test('paused, a new order starts and stops nothing; an off lane still stops its build', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'b'));
  const { ctl, held, free } = rig(db);
  await ctl.tick();
  assert.ok(await until(() => held.has('low')));
  ctl.configure({ paused: true });
  await ctl.tick();
  await free();
  db.upsertTicket(T('high', 'a'));
  db.placeOutcome('a', { order: 0 }); db.placeOutcome('b', { order: 1 });
  assert.equal(await ctl.tick(), 0, 'a paused engine starts nothing on a new order');
  assert.equal(db.openRuns().length, 0);
  ctl.configure({ paused: false, lanes: [lane({ mode: 'off' })] });
  assert.equal(await ctl.tick(), 0, 'an off lane starts nothing on a new order');
  ctl.configure({ lanes: [lane()] });
  assert.equal(await ctl.tick(), 1);
  assert.deepEqual(db.runsIn('running').map(r => r.ticket), ['high'], 'the new order holds once live');
  await free();
});
