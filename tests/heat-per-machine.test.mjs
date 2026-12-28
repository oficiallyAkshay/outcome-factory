// A machine's hot or cool reading limits only its own slots (src/controller.mjs checkHeat). Live, 2026-12-22: the engine machine's
// verdict cut one total for the whole factory, from 11 to 6, and four builds were withdrawn for heat, some of them on the other machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

// Settings total 5: two remote slots for the listed repository `far`, three local ones.
const remote = remoteOf({ cmd: ['runner'], slots: 2, repos: ['far'] }), total = 5;
const lanes = [{ id: 'side', slots: 9 }, { id: 'rest', catchAll: true, slots: 0 }];

// The other machine's meter as src/meters.mjs gives it: a fresh read each call, with its hot or cool state when it says one.
function factory() {
  const db = open(':memory:');
  const file = join(mkdtempSync(join(tmpdir(), 'heat-machine-')), 'verdict');
  let write = 0;
  const say = v => { writeFileSync(file, `${v}\n`); const at = Date.now() / 1000 + ++write / 1000; utimesSync(file, at, at); };
  say('cool');
  const far = { thermal: 'cool', load: 0.1 };
  const remoteMeter = () => ({ name: 'box-2', host: { cores: 8 }, load: { one: far.load * 8 }, memory: { total: 100, free: 80 }, asOf: Date.now() + ++write, everySec: 15, ...(far.thermal && { thermal: { state: far.thermal } }) });
  const adapters = { tracker: local({ db }), agent: { remoteSlots: remote, run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes, slots: total, runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs: 0, heatStopMs: 0, remoteMeter });
  db.upsertTicket({ id: 'H', source: 'local', title: 'Outcome H', job: 'review', intent: 'open', blockers: [], labels: ['stream:side'] });
  // H1 to H4 run only here: each has a run that failed on the other machine (the rule leaves it this machine alone). F1 and F2 go there.
  const BUILD = { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] };
  for (const id of ['H1', 'H2', 'H3', 'H4']) {
    db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'near', labels: ['stream:side'] });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'side', ttl: 600_000, runbook: BUILD });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
    db.kvJson(`failedat:${id}#1`, [{ at: 'other', why: 'its job was refused' }]);
  }
  for (const id of ['F1', 'F2']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', parent: 'H', outcome: 'H', blockers: [], repo: 'far' });
  const places = () => db.runsIn('running').map(r => `${r.ticket} ${db.kv(`${PLACE}${r.id}`) ?? 'local'}`).sort();
  const withdrawn = () => db.runsIn('cancelling', 'cancelled').map(r => `${r.ticket} ${r.withdrawn_by}`).sort();
  return { db, ctl, say, far, places, withdrawn };
}
const COOL = ['F1 remote', 'F2 remote', 'H1 local', 'H2 local', 'H3 local'];

test('the engine machine is hot: the other machine still fills all its slots, and none of its builds is withdrawn', async () => {
  const { db, ctl, say, places, withdrawn } = factory();
  await ctl.tick();
  assert.deepEqual(places(), COOL);
  say('hot'); await ctl.tick();
  say('hot'); await ctl.tick();
  assert.deepEqual(db.heat().slots, { local: { settings: 3, total: 1 }, remote: { settings: 2, total: 2 } });
  assert.deepEqual(db.heat().machines, ['this machine']);
  assert.deepEqual(places().filter(p => p.endsWith('remote')), ['F1 remote', 'F2 remote'], 'both remote slots still hold their builds');
  assert.ok(withdrawn().every(w => w.startsWith('H') && w.endsWith(' heat')), `only builds of this machine stop: ${withdrawn()}`);
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.deepEqual(places().filter(p => p.endsWith('remote')), ['F1 remote', 'F2 remote'], 'the remote slots stay full');
});

test('a local build stopped by heat is of the hot machine, and the ones that stay are the highest in order', async () => {
  const { db, ctl, say, places, withdrawn } = factory();
  await ctl.tick();
  assert.deepEqual(places(), COOL);
  say('hot'); await ctl.tick();
  assert.deepEqual(withdrawn(), ['H3 heat'], 'the lowest-ranked local build stops, and no remote one');
  assert.deepEqual(places(), ['F1 remote', 'F2 remote', 'H1 local', 'H2 local'], 'the highest-ranked local builds stay');
  const stop = db.stops().get('H3');
  assert.equal(stop.reason, 'heat');
  assert.deepEqual(stop.on, ['this machine'], 'the stop names the machine that is hot');
});

test('the other machine is hot: the local slots stay as they are, and only a build there stops for its heat', async () => {
  const { db, ctl, far, places, withdrawn } = factory();
  await ctl.tick();
  assert.deepEqual(places(), COOL);
  far.thermal = 'hot'; await ctl.tick();
  assert.deepEqual(db.heat().slots, { local: { settings: 3, total: 3 }, remote: { settings: 2, total: 1 } });
  assert.deepEqual(db.heat().machines, ['box-2'], 'the reason names the other machine by its meter name');
  assert.deepEqual(withdrawn(), ['F2 heat']);
  assert.deepEqual(db.stops().get('F2').on, ['box-2']);
  assert.deepEqual(places(), ['F1 remote', 'H1 local', 'H2 local', 'H3 local'], 'the local builds go on');
  far.thermal = 'hot'; await ctl.tick(); await ctl.tick();
  assert.deepEqual(places().filter(p => p.endsWith('local')), ['H1 local', 'H2 local', 'H3 local'], 'the local slots stay full');
});

test('with no reading of the other machine, its slots stay at the setting and only its load limit applies', async () => {
  const quiet = factory();
  quiet.far.thermal = null;
  await quiet.ctl.tick();
  assert.deepEqual(quiet.places(), COOL, 'no reading: both remote slots fill, the setting');
  assert.equal(quiet.db.heat(), null, 'no reading is no heat cap');
  const busy = factory();
  busy.far.thermal = null;
  busy.far.load = 5; // over the default load guard: no new run goes there
  await busy.ctl.tick();
  assert.deepEqual(busy.places(), ['H1 local', 'H2 local', 'H3 local'], 'the load limit holds the remote slots: F1 and F2 wait, as a held place is no failure');
  assert.equal(busy.db.heat(), null);
});

test('GET /api/lanes and GET /api/cells name the machine that is hot and give the slots of each machine', async () => {
  const db = open(':memory:');
  const srv = createApi(db, { lanes, slots: total, agent: { remoteSlots: remote } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const get = async path => (await (await fetch(`http://127.0.0.1:${srv.address().port}${path}`)).json()).heat;
  try {
    assert.deepEqual(await get('/api/lanes'), { machines: [], slots: { local: { settings: 3, total: 3 }, remote: { settings: 2, total: 2 } } });
    db.setHeat({ total: 4, reason: 'hot', machines: ['box-2'], slots: { local: { settings: 3, total: 3 }, remote: { settings: 2, total: 1 } } });
    for (const path of ['/api/lanes', '/api/cells']) assert.deepEqual(await get(path), { machines: ['box-2'], slots: { local: { settings: 3, total: 3 }, remote: { settings: 2, total: 1 } } }, path);
  } finally { srv.close(); }
});

test('a card that waits in line names the machine that is hot', () => {
  const db = open(':memory:');
  for (const id of ['A', 'B', 'C']) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [] });
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 3 }], 3, []);
  db.setHeat({ total: 1, reason: 'hot', machines: ['box-2'], slots: { local: { settings: 2, total: 2 }, remote: { settings: 1, total: 0 } } });
  const why = explainer(db, L);
  assert.match(why(db.ticket('C')), / while box-2 is hot$/);
  db.setHeat({ total: 1, reason: 'hot', machines: ['this machine', 'box-2'], slots: { local: { settings: 2, total: 1 }, remote: { settings: 1, total: 0 } } });
  assert.match(explainer(db, L)(db.ticket('C')), / while this machine and box-2 are hot$/);
});
