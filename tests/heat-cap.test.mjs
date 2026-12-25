// The heat cap: while Virama's fresh verdict says hot, the factory's total drops by 1 for each new verdict (down to 1); while it
// says cool, it rises by 1 once cool has held heatRiseMs since the cap last moved, back to the Settings total. No verdict or a stale one applies no cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController, readVerdict, verdictFiles } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
// The total and the reason of the heat cap; db.heat() also names the hot machines and the slots of each (src/controller.mjs checkHeat).
const capOf = db => db.heat() && { total: db.heat().total, reason: db.heat().reason };

const lanes = [{ id: 'main', catchAll: true, slots: 3 }]; // Settings total 3
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] } };

function factory({ heatRiseMs = 0, heatStopMs = 0 } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'heat-')), 'verdict');
  let write = 0;
  // Each say is a new Virama write: a fresh mtime that moves on each call.
  const say = (v, age = 0) => { writeFileSync(file, `${v}\n`); const at = (Date.now() - age) / 1000 + (age ? 0 : ++write / 1000); utimesSync(file, at, at); };
  let clock = 1000;
  const db = open(':memory:', { now: () => ++clock });
  for (let i = 1; i <= 6; i++) db.upsertTicket({ id: `T-${i}`, source: 'test', job: 'build', intent: 'open' });
  let free; const gate = new Promise(r => { free = r; });
  const ctl = createController(db, { lanes, slots: 3, runbooks, code: { hold: async () => { await gate; return { ok: true }; } }, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs, heatStopMs });
  return { db, ctl, say, file, free };
}
const running = db => db.runsIn('running').length;

test('a hot verdict cuts the total by one per new verdict, down to 1, and the runs over it stop', async () => {
  const { db, ctl, say, free } = factory();
  say('hot');
  assert.equal(await ctl.tick(), 2, 'the first hot verdict cuts 3 to 2');
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  assert.equal(await ctl.tick(), 0, 'the same verdict read again takes no second step');
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  say('hot'); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 1, reason: 'hot' });
  say('hot'); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 1, reason: 'hot' }, 'the floor is 1');
  assert.equal(running(db), 1, 'the run over the cap is stopped');
  free(); await ctl.settle();
});

test('a cool verdict raises the total by one per new verdict, back to the Settings total', async () => {
  const { db, ctl, say, free } = factory();
  say('hot'); await ctl.tick(); say('hot'); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 1, reason: 'hot' });
  say('cool'); await ctl.tick();
  assert.ok(running(db) <= 2, 'the cap is 2');
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  say('cool'); assert.equal(await ctl.tick(), 1, 'back at 3: one more starts');
  assert.equal(db.heat(), null, 'at the Settings total the cap is gone');
  say('cool'); await ctl.tick();
  assert.equal(db.heat(), null);
  assert.equal(running(db) + db.runsIn('cancelling').length, 3);
  free(); await ctl.settle();
});

test('after a hot cut, cool verdicts raise the total only once cool has held heatRiseMs', async () => {
  const { db, ctl, say, file, free } = factory({ heatRiseMs: 60_000 });
  const at = s => utimesSync(file, s, s);
  const base = Math.floor(Date.now() / 1000) - 20;
  writeFileSync(file, 'hot\n'); at(base); await ctl.tick();
  writeFileSync(file, 'hot\n'); at(base + 1); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  writeFileSync(file, 'cool\n'); at(base + 2); await ctl.tick();
  writeFileSync(file, 'cool\n'); at(base + 3); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' }, 'cool for 2 seconds raises nothing');
  assert.equal(running(db), 2, 'no run starts into a slot the next cut would take back');
  free(); await ctl.settle();
});

test('no verdict file, or a stale one, applies no cap', async () => {
  const { db, ctl, say, free } = factory();
  say('hot', 60_000);
  assert.equal(readVerdict(join(tmpdir(), 'no-such-verdict-file')), null);
  assert.equal(await ctl.tick(), 3, 'a stale hot verdict is no verdict');
  assert.equal(db.heat(), null);
  free(); await ctl.settle();
});

test('a cap held while the verdict goes stale is lifted at once', async () => {
  const { db, ctl, say, free } = factory();
  say('hot'); await ctl.tick();
  assert.equal(running(db), 2);
  say('hot', 60_000); assert.equal(await ctl.tick(), 1);
  assert.equal(db.heat(), null);
  free(); await ctl.settle();
});

test('the stats show the Settings total, the heat-capped total and the reason', async () => {
  const db = open(':memory:');
  const srv = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], pools: [{ id: 'audits', jobs: ['audit'], slots: 1 }] }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const stats = async () => (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/stats`)).json()).heat;
  try {
    assert.deepEqual(await stats(), { settings: 3, total: 3, reason: null });
    db.setHeat({ total: 1, reason: 'hot' });
    assert.deepEqual(await stats(), { settings: 3, total: 1, reason: 'hot' });
  } finally { srv.close(); }
});

test('SwarmJanitor\'s verdict is read first, and Virama\'s old one is the fallback while the new one is missing or stale', () => {
  const home = mkdtempSync(join(tmpdir(), 'heat-home-'));
  const files = verdictFiles(home);
  assert.deepEqual(files, [join(home, '.swarmjanitor', 'verdict'), join(home, '.virama', 'verdict')]);
  const [fresh, old] = files;
  const put = (file, v, age = 0) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, `${v}\n`); const at = (Date.now() - age) / 1000; utimesSync(file, at, at); };
  assert.equal(readVerdict(files), null, 'neither file: no verdict');
  put(old, 'hot');
  assert.equal(readVerdict(files)?.verdict, 'hot', 'only the old file: it is read');
  put(fresh, 'cool');
  assert.equal(readVerdict(files)?.verdict, 'cool', 'both files: the new one wins');
  put(fresh, 'cool', 60_000);
  assert.equal(readVerdict(files)?.verdict, 'hot', 'a stale new file falls back to the live old one');
});

test('a hot verdict cuts again only heatRiseMs after the last cut, so one short spike stops one run, not one per write', async () => {
  const { db, ctl, file, free } = factory({ heatRiseMs: 30_000 });
  const hot = s => { writeFileSync(file, 'hot\n'); utimesSync(file, s, s); };
  const base = Math.floor(Date.now() / 1000) - 25;
  await ctl.tick();
  assert.equal(running(db), 3);
  hot(base); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' });
  hot(base + 10); await ctl.tick();
  hot(base + 20); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 2, reason: 'hot' }, 'the writes inside the settle time cut nothing more');
  assert.equal(db.runs().filter(r => r.end_reason === 'withdrawn').length, 1, 'one run withdrawn, not three');
  hot(base + 30); await ctl.tick();
  assert.deepEqual(capOf(db), { total: 1, reason: 'hot' }, 'hot past the settle time cuts again');
  free(); await ctl.settle();
});

test('a run the heat cap withdraws names heat as its cause', async () => {
  const { db, ctl, say, free } = factory();
  await ctl.tick();
  say('hot'); await ctl.tick();
  const [r, ...more] = db.runs().filter(x => x.end_reason === 'withdrawn');
  assert.equal(more.length, 0);
  assert.equal(r.withdrawn_by, 'heat');
  free(); await ctl.settle();
});

test('a run the pause withdraws names pause as its cause', async () => {
  const { db, ctl, free } = factory();
  await ctl.tick();
  ctl.configure({ lanes, slots: 3, paused: true });
  await ctl.tick();
  assert.deepEqual(db.runs().map(r => r.withdrawn_by), ['pause', 'pause', 'pause']);
  free(); await ctl.settle();
});
