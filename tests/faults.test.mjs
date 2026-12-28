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
import { THRESHOLDS, ROOT, codePlace, createFaults, crashMarker } from '../src/faults.mjs';

const ID = '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41';
const MESSAGE = 'token leaked at /srv/someone/private notes';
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
  const busy = { runsIn: () => [{ id: 'r1', state: 'running', started: stale }], runSteps: () => [{ id: 'build', state: 'running', fresh: THRESHOLDS.loop.repeats, attempts: 1, at: stale }] };
  const fresh = { runsIn: () => [{ id: 'r1', state: 'running', started: t }], runSteps: () => [{ id: 'build', state: 'running', fresh: THRESHOLDS.loop.repeats - 1, attempts: 1, at: t }] };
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
    // A place is sent only for an error thrown in our code (origin ours); a detector's own place is never sent.
    if (ev.properties.origin === 'ours') {
      assert.match(ev.properties.file, /^(src|bin|adapters)\/[\w/-]+\.mjs$/, ev.properties.kind);
      assert.ok(Number.isInteger(ev.properties.line), ev.properties.kind);
    } else assert.equal(ev.properties.file, undefined, ev.properties.kind);
  }
  assert.deepEqual(got.filter(x => ['loop', 'stuck', 'idle', 'slow'].includes(x.properties.kind)).map(x => [x.properties.kind, x.properties.origin, x.properties.file]).sort(),
    [['idle', 'none', undefined], ['loop', 'none', undefined], ['slow', 'none', undefined], ['stuck', 'none', undefined]]);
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

test('a stuck report names the kind of step that was running, a job step by its code name, and the minutes since its last progress', async () => {
  const t = 10 ** 9, stale = t - 95 * 60_000;
  const { faults, events } = launch({ now: () => t });
  const runbook = { id: 'build', steps: [{ id: 'agent', kind: 'agent', index: 'x.md' }, { id: 'open-pull-request', kind: 'code', run: 'github.push' }] };
  const stuckOn = (run, step) => ({ meta: () => null, runsIn: () => [{ id: run, state: 'running', started: stale }], runbookOf: () => runbook,
    runSteps: () => [{ id: 'build/agent', state: step === 'agent' ? 'running' : 'done', attempts: 1, at: stale - 1 }, ...(step === 'agent' ? [] : [{ id: 'build/open-pull-request', state: 'running', attempts: 1, at: stale }])] });
  await faults.watch(stuckOn('r1', 'agent'), { paused: true });
  await faults.watch(stuckOn('r2', 'job'), { paused: true });
  const got = events().map(x => x.properties);
  assert.deepEqual(got.map(p => [p.kind, p.step_kind, p.step, p.idle_minutes]), [['stuck', 'agent', undefined, 95], ['stuck', 'code', 'github.push', 95]],
    'an agent step is named by its kind only (its id is the user\'s own); a job step by the engine function it runs');
  for (const p of got) assert.doesNotThrow(() => buildEvent('engine_fault', Object.fromEntries(Object.entries(p).filter(([k]) => k in ALLOWLIST.events.engine_fault.fields)), { installId: ID, version: '0.3.0', os: '22.13.0' }));
});

test('a step that started the limit many times and is done is no loop: the run moved on', async () => {
  const t = 1_800_000_000_000;
  const { faults, events } = launch({ now: () => t });
  const steps = state => [{ id: 'build', state, fresh: THRESHOLDS.loop.repeats, attempts: THRESHOLDS.loop.repeats, at: t }];
  const db = open(':memory:', { now: () => t });
  const view = state => Object.assign(Object.create(db), { runsIn: () => [{ id: 'r1', state: 'running', started: t }], runSteps: () => steps(state) });
  await faults.watch(view('done'), { lanes: LANES, slots: 0, paused: true });
  assert.equal(events().length, 0, 'a done step reports nothing');
  await faults.watch(view('running'), { lanes: LANES, slots: 0, paused: true });
  assert.deepEqual(events().map(e => e.properties.kind), ['loop'], 'the same count on an open step is a loop');
});

test('a tracker rate-limit wait is no connect fault, however many calls in a row it holds', () => {
  const { faults, events } = launch({ now: () => 10 ** 9 });
  const e = Object.assign(ours('adapters/tracker/core.mjs', 133, 'limited'), { retryAt: 10 ** 9 + 60_000, tracker: 'linear', message: 'linear: rate limit, retry at 2026-12-22T00:00:00.000Z' });
  assert.equal(faults.connect('linear', 99, e), null);
  assert.equal(events().length, 0);
});

test('an uncaught report names the class and the Node code of the error from fixed lists, never its message', async () => {
  const { faults, events } = launch();
  const e = Object.assign(ours('src/api.mjs', 135, 'send'), { name: 'Error', code: 'ERR_STREAM_WRITE_AFTER_END' });
  await faults.uncaught(e);
  await faults.uncaught(Object.assign(ours('src/api.mjs', 136, 'send'), { name: 'WeirdError', code: 'E_PRIVATE' }));
  await faults.uncaught(ours('src/api.mjs', 137, 'send'));
  const got = events().map(x => [x.properties.error_name, x.properties.error_code]);
  assert.deepEqual(got, [['error', 'err_stream_write_after_end'], ['other', 'other'], ['error', undefined]]);
  assert.ok(!JSON.stringify(events()).includes(MESSAGE));
});
