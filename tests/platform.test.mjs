import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createPlatform } from '../adapters/platform/index.mjs';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const tempHome = () => mkdtempSync(join(tmpdir(), 'of-platform-'));

// A fake command runner: records every call, answers from a table keyed by "cmd arg0 arg1 …".
function fakeRun(answers = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    for (const [k, v] of Object.entries(answers)) {
      if (line.startsWith(k)) { if (v instanceof Error) throw v; return typeof v === 'function' ? v(line) : v; }
    }
    return '';
  };
  return { run, calls };
}

test('secret reads the macOS Keychain first', async () => {
  const { run, calls } = fakeRun({ 'security find-generic-password': 'k-from-keychain\n' });
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env: {} });
  assert.equal(await p.secret('linear-key'), 'k-from-keychain');
  assert.equal(calls[0], 'security find-generic-password -s outcome-factory -a linear-key -w');
});

test('the Keychain read is bounded, so a dialog no one answers cannot hold serve', async () => {
  let opts;
  const p = createPlatform({ os: 'darwin', home: tempHome(), run: async (c, a, o) => { opts = o; return 'k\n'; }, env: {} });
  await p.secret('linear-key');
  assert.ok(opts?.timeout <= 10_000);
});

test('secret falls back to env on macOS when the Keychain has no item', async () => {
  const { run } = fakeRun({ 'security': new Error('item not found') });
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env: { LINEAR_KEY: 'k-env' } });
  assert.equal(await p.secret('linear-key'), 'k-env');
});

test('envSecret puts a Keychain key into env when env has none (the Mac app stores the Linear key there)', async () => {
  const { run } = fakeRun({ 'security find-generic-password': 'k-from-keychain\n' });
  const env = {};
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env });
  assert.equal(await p.envSecret('LINEAR_API_KEY'), true);
  assert.equal(env.LINEAR_API_KEY, 'k-from-keychain');
});

test('envSecret keeps a key that env already has and reads no Keychain', async () => {
  const { run, calls } = fakeRun({ 'security find-generic-password': 'k-from-keychain\n' });
  const env = { LINEAR_API_KEY: 'k-env' };
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env });
  assert.equal(await p.envSecret('LINEAR_API_KEY'), true);
  assert.equal(env.LINEAR_API_KEY, 'k-env');
  assert.equal(calls.length, 0);
});

test('envSecret leaves env alone when no key is anywhere', async () => {
  const { run } = fakeRun({ 'security': new Error('item not found') });
  const env = {};
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env });
  assert.equal(await p.envSecret('LINEAR_API_KEY'), false);
  assert.equal('LINEAR_API_KEY' in env, false);
});

test('secret reads env on Linux and never calls the Keychain', async () => {
  const { run, calls } = fakeRun();
  const p = createPlatform({ os: 'linux', home: tempHome(), run, env: { OF_LINEAR_KEY: 'k-prefixed' } });
  assert.equal(await p.secret('linear-key'), 'k-prefixed');
  assert.equal(calls.length, 0);
});

test('secret throws a clear error when no source has the value', async () => {
  const p = createPlatform({ os: 'linux', home: tempHome(), run: fakeRun().run, env: {} });
  await assert.rejects(p.secret('linear-key'), /no secret linear-key.*LINEAR_KEY/);
});

test('Windows is a stub that says so', async () => {
  const p = createPlatform({ os: 'win32', home: tempHome(), run: fakeRun().run, env: {} });
  await assert.rejects(p.service.install({ bin: '/b', config: '/c' }), /Windows is not supported yet/);
});

test('launchd: install, start, status, stop, uninstall', async () => {
  const home = tempHome();
  const { run, calls } = fakeRun({ 'launchctl print': 'state = running\n\tpid = 4242\n' });
  const p = createPlatform({ os: 'darwin', home, run, env: {}, uid: 501 });
  const f = await p.service.install({ node: '/n', bin: '/b', config: '/c' });
  assert.equal(f.path, join(home, 'Library/LaunchAgents/dev.outcome-factory.plist'));
  assert.match(readFileSync(f.path, 'utf8'), /<string>serve<\/string>/);
  await p.service.start();
  assert.ok(calls.includes(`launchctl bootstrap gui/501 ${f.path}`));
  assert.deepEqual(await p.service.status(), { installed: true, running: true, pid: 4242 });
  await p.service.stop();
  assert.ok(calls.includes('launchctl bootout gui/501/dev.outcome-factory'));
  await p.service.uninstall();
  assert.equal(existsSync(f.path), false);
});

test('launchd status reports not running when launchctl knows no such service', async () => {
  const { run } = fakeRun({ 'launchctl print': new Error('Could not find service') });
  const p = createPlatform({ os: 'darwin', home: tempHome(), run, env: {}, uid: 501 });
  assert.deepEqual(await p.service.status(), { installed: false, running: false, pid: null });
});

test('systemd: install, start, status, stop, uninstall', async () => {
  const home = tempHome();
  const { run, calls } = fakeRun({ 'systemctl --user show': 'ActiveState=active\nMainPID=77\n' });
  const p = createPlatform({ os: 'linux', home, run, env: {} });
  const f = await p.service.install({ node: '/n', bin: '/b', config: '/c' });
  assert.equal(f.path, join(home, '.config/systemd/user/outcome-factory.service'));
  assert.match(readFileSync(f.path, 'utf8'), /StandardOutput=append:/);
  assert.ok(calls.includes('systemctl --user daemon-reload'));
  await p.service.start();
  assert.ok(calls.includes('systemctl --user enable --now outcome-factory'));
  assert.deepEqual(await p.service.status(), { installed: true, running: true, pid: 77 });
  await p.service.stop();
  assert.ok(calls.includes('systemctl --user stop outcome-factory'));
  await p.service.uninstall();
  assert.ok(calls.includes('systemctl --user disable --now outcome-factory'));
  assert.equal(existsSync(f.path), false);
});

test('the service log rotates past its size and keeps a fixed number of old files', () => {
  const home = tempHome();
  const p = createPlatform({ os: 'darwin', home, run: fakeRun().run, env: {} });
  const log = p.logPath;
  mkdirSync(dirname(log), { recursive: true });
  for (let i = 1; i <= 4; i++) {
    writeFileSync(log, `round ${i} `.repeat(20));
    assert.equal(p.rotateLog({ maxBytes: 50, keep: 2 }), true);
  }
  assert.equal(statSync(log).size, 0);
  assert.match(readFileSync(`${log}.1`, 'utf8'), /round 4/);
  assert.match(readFileSync(`${log}.2`, 'utf8'), /round 3/);
  assert.equal(existsSync(`${log}.3`), false);
  writeFileSync(log, 'small');
  assert.equal(p.rotateLog({ maxBytes: 50, keep: 2 }), false);
});

test('the load guard calls the machine busy on high CPU load or low memory', async () => {
  const sys = (load, free) => ({ loadavg: () => [load, 0, 0], cpus: () => new Array(4), freemem: () => free, totalmem: () => 100 });
  const mk = s => createPlatform({ os: 'linux', home: tempHome(), run: fakeRun().run, env: {}, sys: s });
  assert.equal((await mk(sys(1, 50)).busy()).busy, false);
  assert.match((await mk(sys(8, 50)).busy()).reason, /cpu/);
  assert.match((await mk(sys(1, 2)).busy()).reason, /memory/);
});

test('the load guard on macOS counts inactive pages as free memory', async () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1000.\nPages inactive: 30000.\nPages speculative: 1000.\n';
  const { run } = fakeRun({ 'vm_stat': vm });
  const sys = { loadavg: () => [0.5, 0, 0], cpus: () => new Array(8), freemem: () => 16384 * 1000, totalmem: () => 16384 * 100000 };
  const r = await createPlatform({ os: 'darwin', home: tempHome(), run, env: {}, sys }).busy();
  assert.equal(r.busy, false);
  assert.ok(Math.abs(r.freeRatio - 0.32) < 1e-9);
});

test('sleep prevention holds one caffeinate while any job runs', () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => { const c = { cmd, args, killed: false, kill() { c.killed = true; }, unref() {} }; spawned.push(c); return c; };
  const p = createPlatform({ os: 'darwin', home: tempHome(), run: fakeRun().run, env: {}, spawnImpl, pid: 99 });
  p.awake.acquire(); p.awake.acquire();
  assert.equal(spawned.length, 1);
  assert.deepEqual([spawned[0].cmd, ...spawned[0].args], ['caffeinate', '-i', '-w', '99']);
  p.awake.release();
  assert.equal(spawned[0].killed, false);
  p.awake.release();
  assert.equal(spawned[0].killed, true);
});

test('the controller starts no new slots while the guard says busy, and keeps the machine awake during jobs', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'j', outcome: 'a', rank: 1, intent: 'open' });
  const seen = [];
  const awake = { acquire: () => seen.push('up'), release: () => seen.push('down') };
  let busy = true;
  const cfg = { lanes: [{ id: 'any', catchAll: true, slots: 1 }], slots: 1, runbooks: { j: { id: 'j', steps: [{ id: 's', kind: 'code', run: 'ok' }] } }, code: { ok: () => 'ok' }, guard: async () => ({ busy }), awake };
  const c = createController(db, cfg);
  assert.equal(await c.tick(), 0);
  busy = false;
  assert.equal(await c.tick(), 1);
  await c.settle();
  assert.deepEqual(seen, ['up', 'down']);
});

test('a load guard that hangs or throws does not stall the tick: it counts as not busy', async () => {
  for (const guard of [() => new Promise(() => {}), async () => { throw new Error('vm_stat wedged'); }]) {
    const db = open(':memory:');
    db.upsertTicket({ id: 'T-1', source: 'test', job: 'j', outcome: 'a', rank: 1, intent: 'open' });
    const logs = [];
    const c = createController(db, { lanes: [{ id: 'any', catchAll: true, slots: 1 }], slots: 1, policy: { callTimeout: 50 }, log: m => logs.push(m),
      runbooks: { j: { id: 'j', steps: [{ id: 's', kind: 'code', run: 'ok' }] } }, code: { ok: () => 'ok' }, guard });
    assert.equal(await c.tick(), 1);
    await c.settle();
    assert.ok(logs.some(l => /load guard not read/.test(l)));
  }
});

test('a macOS memory read that fails holds no start', async () => {
  const run = async () => { throw new Error('vm_stat timed out'); };
  const sys = { loadavg: () => [0.5, 0, 0], cpus: () => new Array(8), freemem: () => 1, totalmem: () => 1000 };
  assert.equal((await createPlatform({ os: 'darwin', home: tempHome(), run, env: {}, sys }).busy()).busy, false);
});

test('the macOS memory read passes vm_stat a short timeout', async () => {
  const seen = [];
  const run = async (cmd, args, o) => { seen.push({ cmd, o }); return 'page size of 4096 bytes\nPages free: 10.\n'; };
  const sys = { loadavg: () => [0, 0, 0], cpus: () => [1], freemem: () => 1, totalmem: () => 1e6 };
  await createPlatform({ os: 'darwin', home: tempHome(), run, env: {}, sys }).busy();
  assert.ok(seen.find(x => x.cmd === 'vm_stat').o.timeout <= 10000);
});
