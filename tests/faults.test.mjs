// Engine faults reach PostHog as engine_fault: each kind reads its limit from the one thresholds file, every report holds code
// places only (no absolute path, no message), a second identical fault in one launch sends nothing, a hard crash marker becomes a
// report on the next start, and nothing is sent with usage sharing off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { ALLOWLIST, buildEvent } from '../src/telemetry.mjs';
import { pullAndTick } from '../src/intake.mjs';
import { THRESHOLDS, ROOT, codePlace, createFaults, crashMarker, plantedKinds, plantFaults } from '../src/faults.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const MESSAGE = 'token leaked at /Users/someone/private notes';
const KINDS = ALLOWLIST.events.engine_fault.fields.kind.values;
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];

// An error thrown in our own code: its stack names a file under the source root.
const ours = (file, line, fn) => Object.assign(new Error(MESSAGE), { stack: `Error: ${MESSAGE}\n    at ${fn} (${join(ROOT, ...file.split('/'))}:${line}:9)\n    at node:internal/process:1:1` });

// One launch with usage sharing on (or off) and PostHog faked: every body sent is kept.
function launch({ usage = true, home = mkdtempSync(join(tmpdir(), 'of-faults-')), now } = {}) {
  const consentFile = join(home, 'consent.json');
  writeFileSync(consentFile, JSON.stringify({ usage, install_id: ID }));
  const bodies = [];
  const fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  const faults = createFaults({ home, sendOpts: { consentFile, key: 'phc_test', fetch, isTest: true }, now, appVersion: '1.4.0' });
  return { home, faults, bodies, events: () => bodies.map(b => b.batch[0]) };
}

test('one thresholds file holds one limit for every fault kind on the allowlist', () => {
  assert.deepEqual(Object.keys(THRESHOLDS).filter(k => k !== 'about').sort(), [...KINDS].sort());
  for (const k of KINDS) {
    const limits = Object.entries(THRESHOLDS[k]).filter(([n]) => n !== 'summary');
    assert.equal(limits.length, 1, k);
    assert.ok(Number.isFinite(limits[0][1]) && limits[0][1] > 0, k);
  }
});

test('a code place is a file relative to our source root, a line and a function of our own code', () => {
  assert.deepEqual(codePlace(ours('src/engine.mjs', 12, 'Object.readThing').stack), { file: 'src/engine.mjs', line: 12, function: 'Object.readThing' });
  assert.deepEqual(codePlace(`Error\n    at file://${join(ROOT, 'adapters', 'tracker', 'linear.mjs')}:7:3`), { file: 'adapters/tracker/linear.mjs', line: 7 });
  assert.deepEqual(codePlace('Error\n    at x (/opt/elsewhere/lib.mjs:1:1)\n    at node:fs:3:3'), {}, 'no frame of ours: no place');
});

test('each kind fires at its threshold, not below, and its event passes the allowlist with no absolute path and no message', async () => {
  let t = 10 ** 9;
  const { faults, events } = launch({ now: () => t });
  const e = ours('adapters/tracker/linear.mjs', 40, 'pull');

  assert.equal(faults.connect('linear', THRESHOLDS.connect.failures - 1, e), null);
  await faults.connect('linear', THRESHOLDS.connect.failures, e);
  assert.equal(faults.slow(THRESHOLDS.slow.seconds * 1000), null);
  await faults.slow(THRESHOLDS.slow.seconds * 1000 + 1);
  await faults.uncaught(ours('src/controller.mjs', 300, 'tick'));

  // A loop and a stuck run: one step started the limit's number of times, and a running run with no change for the limit.
  const stale = t - THRESHOLDS.stuck.minutes * 60_000 - 1;
  const busy = { runsIn: () => [{ id: 'r1', state: 'running', started: stale }], runSteps: () => [{ id: 'build', attempts: THRESHOLDS.loop.repeats, at: stale }] };
  const fresh = { runsIn: () => [{ id: 'r1', state: 'running', started: t }], runSteps: () => [{ id: 'build', attempts: THRESHOLDS.loop.repeats - 1, at: t }] };
  const db = open(':memory:', { now: () => t });
  await faults.watch(Object.assign(Object.create(db), fresh), { lanes: LANES, slots: 0, paused: true });
  assert.equal(events().length, 3, 'a fresh run under the loop limit, paused: no loop, no stuck, no idle');
  await faults.watch(Object.assign(Object.create(db), busy), { lanes: LANES, slots: 0, paused: true });

  // Idle: ready work with a free slot and nothing running, for the limit. Paused, it is never idle.
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'Goal', job: 'outcome' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', title: 'Work', parent: 'G-1', job: 'build', intent: 'open' });
  const up = { lanes: LANES, slots: 0 };
  await faults.watch(db, up);
  t += THRESHOLDS.idle.minutes * 60_000 - 1;
  await faults.watch(db, up);
  assert.ok(!events().some(x => x.properties.kind === 'idle'), 'under the idle limit: no report');
  t += 1;
  await faults.watch(db, up);

  // A hard crash: the marker is written before exit and sent on the next start.
  faults.crashed(ours('bin/of.mjs', 220, 'fatal'));
  await faults.lastCrash();

  const got = events();
  assert.deepEqual(got.map(x => x.properties.kind).sort(), [...KINDS].sort());
  const fields = ALLOWLIST.events.engine_fault.fields;
  for (const ev of got) {
    const own = Object.fromEntries(Object.entries(ev.properties).filter(([k]) => k in fields));
    assert.doesNotThrow(() => buildEvent('engine_fault', own, { installId: ID, version: '0.3.0', os: '22.13.0' }), ev.properties.kind);
    const text = JSON.stringify(ev);
    assert.ok(!text.includes(ROOT), `${ev.properties.kind}: holds the absolute source root`);
    assert.doesNotMatch(text, /leaked|Users|someone|private|"\//, `${ev.properties.kind}: holds a path or the message`);
    assert.equal(ev.properties.mac_version, '1.4.0');
    assert.match(ev.properties.file, /^(src|bin|adapters)\/[\w/-]+\.mjs$/, ev.properties.kind);
    assert.ok(Number.isInteger(ev.properties.line), ev.properties.kind);
  }
  const by = k => got.find(x => x.properties.kind === k).properties;
  assert.deepEqual([by('connect').connector, by('connect').file, by('connect').line, by('connect').function], ['linear', 'adapters/tracker/linear.mjs', 40, 'pull']);
  assert.deepEqual([by('uncaught').file, by('uncaught').function], ['src/controller.mjs', 'tick']);
  assert.deepEqual([by('crash').file, by('crash').line, by('crash').function], ['bin/of.mjs', 220, 'fatal']);
});

test('a second identical fault in one launch sends nothing; the next launch sends it again', async () => {
  const e = ours('src/runner.mjs', 99, 'runJob');
  const a = launch();
  assert.equal((await a.faults.uncaught(e)).sent, 1);
  assert.deepEqual(await a.faults.uncaught(e), { sent: 0, repeat: true });
  assert.equal((await a.faults.uncaught(ours('src/runner.mjs', 100, 'runJob'))).sent, 1, 'another code place is its own report');
  assert.equal(a.bodies.length, 2);
  const b = launch();
  assert.equal((await b.faults.uncaught(e)).sent, 1);
});

test('a hard crash marker becomes one report on the next start, and is then gone', async () => {
  const first = launch();
  first.faults.crashed(ours('src/engine.mjs', 5, 'boot'));
  const marker = crashMarker(first.home);
  assert.ok(existsSync(marker));
  assert.doesNotMatch(readFileSync(marker, 'utf8'), /leaked|Users|someone/, 'the marker holds no message and no path');
  assert.equal(first.bodies.length, 0, 'nothing is sent at exit');
  const next = launch({ home: first.home });
  assert.equal((await next.faults.lastCrash()).sent, 1);
  assert.deepEqual(next.events().map(x => [x.event, x.properties.kind, x.properties.file, x.properties.line]), [['engine_fault', 'crash', 'src/engine.mjs', 5]]);
  assert.equal(existsSync(marker), false);
  assert.equal(await next.faults.lastCrash(), null, 'no marker: no report');
});

test('nothing is sent with usage sharing off', async () => {
  const { faults, bodies } = launch({ usage: false });
  const e = ours('src/engine.mjs', 1, 'boot');
  await faults.uncaught(e);
  await faults.connect('jira', 99, e);
  await faults.slow(10 ** 9);
  faults.crashed(e);
  await faults.lastCrash();
  assert.equal(bodies.length, 0);
});

test('the sender refuses an engine_fault with a message, an absolute or outside file, or a name with a space', () => {
  const opts = { installId: ID, version: '0.3.0', os: '22.13.0' };
  assert.throws(() => buildEvent('engine_fault', { kind: 'uncaught', message: MESSAGE }, opts), /not on the telemetry allowlist/);
  for (const file of [join(ROOT, 'src', 'engine.mjs'), 'src/../../etc.mjs', 'tests/x.mjs', 'src/a b.mjs'])
    assert.throws(() => buildEvent('engine_fault', { kind: 'uncaught', file }, opts), /not a file of our own code/, file);
  assert.throws(() => buildEvent('engine_fault', { kind: 'uncaught', function: 'a b' }, opts), /refused/);
  assert.throws(() => buildEvent('engine_fault', { kind: 'connect', connector: 'acme' }, opts), /listed words/);
});

test('a tracker pull that fails the connect limit in a row is one connect report naming its connector', async () => {
  const { faults, events } = launch();
  const db = open(':memory:');
  const tracker = { name: 'linear', pull: async () => { throw ours('adapters/tracker/linear.mjs', 77, 'pull'); } };
  const b = { cfg: { paused: true }, db, adapters: { tracker }, ctl: { tick: async () => 0 }, faults };
  // Each pull waits out its backoff first: the clock of the last failure is moved back.
  for (let i = 0; i < THRESHOLDS.connect.failures + 1; i++) {
    const h = JSON.parse(db.kv('tracker:pull') ?? '{}');
    if (h.at) db.kv('tracker:pull', JSON.stringify({ ...h, at: 0 }));
    await pullAndTick(b, { warn: () => {} });
    await Promise.resolve();
    if (i < THRESHOLDS.connect.failures - 1) assert.equal(events().length, 0, `failure ${i + 1}: under the limit`);
  }
  await new Promise(ok => setImmediate(ok));
  assert.deepEqual(events().map(x => [x.properties.kind, x.properties.connector, x.properties.file, x.properties.line]), [['connect', 'linear', 'adapters/tracker/linear.mjs', 77]]);
});

test('a release-config engine ignores the fault plant setting; a test build reads it', () => {
  const release = mkdtempSync(join(tmpdir(), 'of-release-'));
  writeFileSync(join(release, 'release.json'), JSON.stringify({ repo: 'someone/outcome-factory' }));
  const dev = mkdtempSync(join(tmpdir(), 'of-dev-'));
  for (const v of ['all', KINDS.join(','), 'crash'])
    assert.deepEqual(plantedKinds({ env: { OF_PLANT_FAULTS: v }, root: release }), [], `release build, setting ${v}`);
  assert.deepEqual(plantedKinds({ env: { OF_PLANT_FAULTS: 'all' }, root: dev }).sort(), [...KINDS].sort());
  assert.deepEqual(plantedKinds({ env: { OF_PLANT_FAULTS: ' slow, nonsense ,crash' }, root: dev }), ['crash', 'slow']);
  assert.deepEqual(plantedKinds({ env: {}, root: dev }), [], 'no setting: nothing planted');
});

test('the fault plant fires every engine kind, each event with is_test true, and never hides a real fault', async () => {
  const home = mkdtempSync(join(tmpdir(), 'of-plant-'));
  const consentFile = join(home, 'consent.json');
  writeFileSync(consentFile, JSON.stringify({ usage: true, install_id: ID }));
  const bodies = [];
  const fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  const sendOpts = { consentFile, key: 'phc_test', fetch, isTest: false };
  const kinds = plantedKinds({ env: { OF_PLANT_FAULTS: 'all' }, root: home });
  const out = await plantFaults(kinds, { home, sendOpts, appVersion: '1.4.0' });
  assert.deepEqual(Object.keys(out).sort(), [...KINDS].sort());
  for (const k of KINDS) assert.equal(out[k]?.sent, 1, k);
  const events = bodies.map(b => b.batch[0]);
  assert.deepEqual(events.map(x => x.properties.kind).sort(), [...KINDS].sort());
  for (const ev of events) {
    assert.equal(ev.event, 'engine_fault');
    assert.equal(ev.properties.is_test, true, ev.properties.kind);
  }
  assert.equal(existsSync(crashMarker(home)), false, 'the planted crash marker is sent and gone');
  // A real fault in the same launch is its own report, sent as a real one.
  const real = createFaults({ home, sendOpts });
  assert.equal((await real.uncaught(new Error('real'))).sent, 1);
  assert.equal(bodies.at(-1).batch[0].properties.is_test, false);
});
