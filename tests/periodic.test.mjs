import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodic } from '../src/intake.mjs';

const H = 3600_000;

test('a paused engine runs no periodic work, and runs it again when resumed', async () => {
  let t = 0, paused = true, learned = 0;
  const due = periodic({ learn: { hours: () => 1, run: () => { learned++; } } }, { paused: () => paused, now: () => t });
  t = 2 * H;
  assert.deepEqual(await due(), []);
  assert.equal(learned, 0);
  paused = false;
  assert.deepEqual(await due(), ['learn']);
  assert.equal(learned, 1);
});

test('a changed interval in the live config takes effect without a restart', async () => {
  let t = 0, hours = 0, runs = 0;
  const due = periodic({ learn: { hours: () => hours, run: () => { runs++; } } }, { now: () => t });
  t = 10 * H;
  await due();
  assert.equal(runs, 0); // off
  hours = 6; // switched on in the config
  await due();
  assert.equal(runs, 1);
  t += 5 * H;
  await due();
  assert.equal(runs, 1);
  hours = 4; // shortened
  await due();
  assert.equal(runs, 2);
});

test('a slow periodic task does not hold the others', async () => {
  let t = 0, release, strays = 0;
  const hold = new Promise(ok => { release = ok; });
  const due = periodic({
    learn: { hours: () => 1, run: () => hold },
    strays: { hours: () => 1, run: () => { strays++; } },
  }, { now: () => t });
  t = 2 * H;
  let giveUp;
  const ran = await Promise.race([due(), new Promise(ok => { giveUp = setTimeout(ok, 500, 'held'); })]);
  clearTimeout(giveUp);
  release();
  assert.deepEqual(ran, ['learn', 'strays']);
  assert.equal(strays, 1);
});

test('an engine that restarts every 10 minutes still takes the hourly snapshot and stray sweep: each task\'s last run is kept in the database', async () => {
  const { open } = await import('../src/db.mjs');
  const db = open(':memory:');
  const M = 60_000;
  let t = 0, snaps = 0, sweeps = 0;
  const tasks = { snapshot: { hours: () => 1, first: 0, run: () => { snaps++; } }, strays: { hours: () => 1, run: () => { sweeps++; } } };
  db.kv('periodic:snapshot', String(-2 * H)); // the last copy is two hours old: the first start takes one
  for (let boot = 0; boot * 10 * M < 70 * M; boot++) {
    const due = periodic(tasks, { now: () => t, db });
    for (let step = 0; step < 20 && t < 70 * M; step++) { t += 30_000; await due(); } // 10 minutes of the 30 s timer, then an update restart
  }
  assert.ok(snaps >= 2, `timed snapshots: ${snaps}`);
  assert.ok(sweeps >= 1, `stray sweeps: ${sweeps}`);
  assert.equal(Number(db.kv('periodic:strays')) > 0, true);
});

test('a task with a retry time is kept only once it succeeds: a cut run is taken at the next start, a failed one waits its retry time', async () => {
  const { open } = await import('../src/db.mjs');
  const { snapshotPass } = await import('../src/engine-alarm.mjs');
  const db = open(':memory:');
  const M = 60_000;
  let t = 0, runs = 0, ends;
  const tasks = { snapshot: { hours: () => 1, first: 0, retry: 15 * M, run: () => { runs++; return ends; } } };
  const step = async (due, ms) => { t += ms; await due(); await new Promise(ok => setImmediate(ok)); };
  ends = new Promise(() => {}); // the engine stops while this one runs
  await step(periodic(tasks, { now: () => t, db }), 30_000);
  assert.equal(db.kv('periodic:snapshot'), null);
  ends = false;
  const due = periodic(tasks, { now: () => t, db });
  await step(due, 30_000);
  assert.equal(runs, 2, 'the next start takes it at once');
  for (let i = 0; i < 29; i++) await step(due, 30_000);
  assert.equal(runs, 2, 'no run every 30 s');
  ends = true;
  await step(due, 30_000);
  assert.equal(runs, 3);
  assert.equal(Number(db.kv('periodic:snapshot')), t);
  for (let i = 0; i < 119; i++) await step(due, 30_000);
  assert.equal(runs, 3, 'then hourly');
  await step(due, 30_000);
  assert.equal(runs, 4);
  assert.equal(await snapshotPass({ pruneRunInputs() {}, snapshot: async () => { throw new Error('full'); }, alarm() {} }), false);
});
