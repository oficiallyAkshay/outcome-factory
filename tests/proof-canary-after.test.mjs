import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { canaryAfterUpdate, canaryOverdue, canaryWatch, lastCanary, VERSION_KEY } from '../src/proof-canary.mjs';

const target = { repo: 'acme/canary-repo', stream: 'OF-System' };
const apiOf = mode => async () => ({ lanes: [{ id: 'OF-System', mode: mode.now }] });

test('a start with the stream off records a skip, keeps the version unset, and runs once the stream is live', async () => {
  const db = open(), mode = { now: 'off' }, ran = [];
  const run = async () => { ran.push(1); return [{ name: 'x', ok: true, readings: 1, seconds: 2 }]; };
  const deps = { api: apiOf(mode), repoName: 'canary', run };
  assert.equal(await canaryAfterUpdate(db, target, 'v9.9.9', deps), 'skipped');
  assert.equal(db.kv(VERSION_KEY), null);
  const skip = lastCanary(db);
  assert.equal(skip.version, 'v9.9.9'); assert.equal(skip.ok, false); assert.match(skip.error, /OF-System is off/); assert.equal(skip.results[0].result, 'skip');
  assert.equal(ran.length, 0);
  mode.now = 'live';
  assert.equal(await canaryAfterUpdate(db, target, 'v9.9.9', deps), null);
  assert.equal(ran.length, 1); assert.equal(db.kv(VERSION_KEY), 'v9.9.9'); assert.equal(lastCanary(db).ok, true);
});

test('the watch tries again until the stream is live', async () => {
  const db = open(), mode = { now: 'off' }; let ran = 0, fn = null;
  const timers = { setTimeout: f => { fn = f; return {}; }, clearTimeout() {} };
  const w = canaryWatch(db, { canary: target, name: 'canary' }, 'v1', { api: apiOf(mode), run: async () => { ran++; return []; }, timers });
  await fn(); assert.equal(ran, 0); assert.equal(lastCanary(db).results[0].result, 'skip');
  mode.now = 'live'; await fn(); assert.equal(ran, 1);
  w.stop();
});

test('no target and a repository missing from adapters.repos are recorded as skips', async () => {
  for (const [t, re] of [[null, /no repository/], [{ canary: target, name: null }, /not in adapters\.repos/]]) {
    const db = open(); let fn = null;
    canaryWatch(db, t, 'v2', { api: apiOf({ now: 'live' }), timers: { setTimeout: f => { fn = f; return {}; }, clearTimeout() {} } });
    await fn();
    assert.match(lastCanary(db).error, re); assert.equal(lastCanary(db).ok, false);
  }
});

test('the proof-canary alarm is raised when no pass is recorded for the running version an hour after start', () => {
  const db = open(); let t = 1_000_000;
  assert.equal(canaryOverdue(db, 'v3', t, () => t + 59 * 60_000), false);
  assert.equal(db.alarmed('proof-canary').count, 0);
  assert.equal(canaryOverdue(db, 'v3', t, () => t + 61 * 60_000), true);
  assert.equal(db.alarmed('proof-canary').count, 1);
  canaryOverdue(db, 'v3', t, () => t + 66 * 60_000);
  assert.equal(db.alarmed('proof-canary').count, 1);
});

test('no alarm when the running version has passed', async () => {
  const db = open();
  await canaryAfterUpdate(db, target, 'v4', { api: apiOf({ now: 'live' }), repoName: 'c', run: async () => [] });
  assert.equal(canaryOverdue(db, 'v4', 0, () => 10 * 3600_000), false);
  assert.equal(db.alarmed('proof-canary').count, 0);
});

test('no canary target raises the proof-canary alarm on the first tick, naming the --use command', async () => {
  for (const t of [null, { canary: target, name: null }]) {
    const db = open(); let fn = null;
    canaryWatch(db, t, 'v5', { api: apiOf({ now: 'live' }), timers: { setTimeout: f => { fn = f; return {}; }, clearTimeout() {} } });
    assert.equal(db.alarmed('proof-canary').count, 0);
    await fn();
    assert.equal(db.alarmed('proof-canary').count, 1);
    assert.match(db.alarms().find(a => a.key === 'proof-canary').text, /outcome-factory proof canary --use <repository>/);
    await fn();
    assert.equal(db.alarmed('proof-canary').count, 1);
  }
});

test('three restarts of the watch within an hour on one version do not reset the overdue clock', async () => {
  const db = open(); let t = 5_000_000;
  const starts = [0, 20, 40].map(m => () => { t = 5_000_000 + m * 60_000; const w = canaryWatch(db, { canary: target, name: 'canary' }, 'v6', { api: apiOf({ now: 'off' }), now: () => t, timers: { setTimeout: () => ({}), clearTimeout() {} } }); return w; });
  for (const start of starts) { const w = start(); await w.tick(); w.stop(); }
  assert.equal(db.alarmed('proof-canary').count, 0);
  t = 5_000_000 + 59 * 60_000; assert.equal(canaryOverdue(db, 'v6', t, () => t), false);
  t = 5_000_000 + 61 * 60_000; assert.equal(canaryOverdue(db, 'v6', t, () => t), true);
  assert.equal(db.alarmed('proof-canary').count, 1);
});

test('a run that threw a lost connection is tried again, and settles after 3 tries', async () => {
  const db = open(); let n = 0;
  const run = async () => { n++; throw new Error('fetch failed'); };
  const deps = { api: apiOf({ now: 'live' }), repoName: 'canary', run };
  await canaryAfterUpdate(db, target, 'v7', deps); assert.equal(db.kv(VERSION_KEY), null);
  await canaryAfterUpdate(db, target, 'v7', deps); assert.equal(db.kv(VERSION_KEY), null);
  await canaryAfterUpdate(db, target, 'v7', deps); assert.equal(db.kv(VERSION_KEY), 'v7');
  assert.equal(await canaryAfterUpdate(db, target, 'v7', deps), null); assert.equal(n, 3);
});
