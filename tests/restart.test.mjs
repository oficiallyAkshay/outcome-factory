import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restartEngine } from '../src/restart.mjs';

const parts = (over = {}) => {
  const seen = { exits: [], released: 0, spawned: 0, errs: [] };
  return { seen, args: {
    sched: { close() {} }, api: { close: ok => ok() }, ctl: { handoff: async () => ({ handed: [] }) }, db: { close() {} },
    release: () => { seen.released++; }, version: '9.9.9', log() {}, err: m => seen.errs.push(m), supervised: '',
    spawnNew: () => { seen.spawned++; }, exit: c => { seen.exits.push(c); }, ...over } };
};

test('a restart whose handoff fails releases the claim and exits, never keeps a half-closed engine', async () => {
  const { seen, args } = parts({ ctl: { handoff: async () => { throw new Error('database is busy'); } } });
  await restartEngine(args);
  assert.equal(seen.released, 1);
  assert.deepEqual(seen.exits, [1]);
  assert.equal(seen.spawned, 0);
  assert.match(seen.errs[0], /database is busy/);
});

test('a failed restart under a supervisor exits 75 so the supervisor starts it again', async () => {
  const { seen, args } = parts({ supervised: '1', api: { close: () => { throw new Error('boom'); } } });
  await restartEngine(args);
  assert.deepEqual(seen.exits, [75]);
  assert.equal(seen.released, 1);
});

test('a good restart hands over, releases once and starts the new engine', async () => {
  const { seen, args } = parts();
  await restartEngine(args);
  assert.deepEqual(seen.exits, [0]);
  assert.equal(seen.released, 1);
  assert.equal(seen.spawned, 1);
});

test('a stop whose shutdown throws still releases the claim and exits, never stays a dead engine', async () => {
  const { stopEngine } = await import('../src/restart.mjs');
  const { seen, args } = parts({ ctl: { shutdown: async () => { throw new Error('database is busy'); } }, api: { close() {} } });
  await stopEngine(args);
  assert.equal(seen.released, 1);
  assert.deepEqual(seen.exits, [1]);
  const sup = parts({ supervised: '1', ctl: { shutdown: async () => { throw new Error('x'); } }, api: { close() {} } });
  await stopEngine(sup.args);
  assert.deepEqual(sup.seen.exits, [75]);
});

test('a stop that hangs is cut by the hard timer', async () => {
  const { stopEngine } = await import('../src/restart.mjs');
  const { seen, args } = parts({ ctl: { shutdown: () => new Promise(() => {}) }, api: { close() {} }, hardMs: 30 });
  stopEngine(args);
  await new Promise(ok => setTimeout(ok, 120));
  assert.equal(seen.released, 1);
  assert.deepEqual(seen.exits, [1]);
});

test('a restart does not wait for an open API connection past the close timeout', async () => {
  let cut = 0;
  const { seen, args } = parts({ api: { close() {}, closeAllConnections: () => { cut++; } }, apiCloseMs: 30 });
  await restartEngine(args);
  assert.equal(cut, 1);
  assert.deepEqual(seen.exits, [0]);
});

test('the restart log line gives the time of the api close, the drain and the handoff, so a late restart names its slow step', async () => {
  const lines = [];
  const { args } = parts({ log: (...a) => lines.push(a.join(' ')), drain: () => new Promise(ok => setTimeout(ok, 60)) });
  await restartEngine(args);
  const m = /updated to 9\.9\.9; restarting, 0 running job\(s\) keep running \(api (\d+) ms, drain (\d+) ms, handoff (\d+) ms\)$/.exec(lines[0]);
  assert.ok(m, lines[0]);
  assert.ok(Number(m[2]) >= 50, `the drain took ${m[2]} ms`);
});
