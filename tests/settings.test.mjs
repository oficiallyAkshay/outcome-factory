import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveSettings, recommendSlots, GB } from '../src/settings.mjs';
import { integrations, onPath } from '../src/integrations.mjs';
import { createApi } from '../src/api.mjs';
import { open as openDb } from '../src/db.mjs';

const cfgFile = (body = { slots: 2 }) => { const d = mkdtempSync(join(tmpdir(), 'of-set-')); const f = join(d, 'outcome-factory.json'); writeFileSync(f, JSON.stringify(body)); return f; };

test('settings: pause, slots and a chosen tool are written to the config file; a bad value is refused', () => {
  const f = cfgFile({ slots: 2, port: 7000 });
  assert.deepEqual(saveSettings(f, { paused: true, slots: 5, companions: { logins: 'claude-swap' } }), { paused: true, slots: 5, companions: { logins: 'claude-swap' } });
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), { slots: 5, port: 7000, paused: true, companions: { logins: 'claude-swap' } });
  assert.throws(() => saveSettings(f, { slots: 0 }), { status: 400 });
  assert.throws(() => saveSettings(f, { paused: 'yes' }), { status: 400 });
  assert.throws(() => saveSettings(f, { companions: { email: 'x' } }), { status: 400 });
  assert.deepEqual(saveSettings(f, { companions: { logins: null } }).companions, {});
});

test('slot advice: one core and 2 GB a run, two cores kept back', () => {
  assert.deepEqual(recommendSlots({ cores: 12, memory: 16 * GB }), { slots: 8, limit: 'memory' });
  assert.deepEqual(recommendSlots({ cores: 8, memory: 64 * GB }), { slots: 6, limit: 'cores' });
  assert.deepEqual(recommendSlots({ cores: 2, memory: 1 * GB }), { slots: 1, limit: 'cores' });
});

test('a tool in ~/.local/bin is found even when the service path leaves that folder out', () => {
  const home = mkdtempSync(join(tmpdir(), 'of-home-'));
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  writeFileSync(join(home, '.local/bin/trash-panda'), '#!/bin/sh\n'); chmodSync(join(home, '.local/bin/trash-panda'), 0o755);
  assert.equal(onPath('trash-panda', { path: '/usr/bin', home }), true);
  assert.equal(onPath('no-such-tool-here', { path: '/usr/bin', home }), false);
});

test('roles: the chosen tool is in use, else the recommended one', async () => {
  let pick = {};
  const tools = integrations({ os: 'darwin', find: () => true, chosen: () => pick });
  const use = async () => Object.fromEntries((await tools.roles()).map(r => [r.id, r.inUse]));
  assert.deepEqual(await use(), { agent: 'claude', logins: 'poolshark', cleanup: 'trash-panda', resources: 'virama' });
  pick = { logins: 'claude-swap' };
  assert.equal((await use()).logins, 'claude-swap');
});

test('GET and POST /api/config change the settings, and stats carry the machine size and slot advice', async () => {
  const f = cfgFile({ slots: 3 });
  const server = createApi(openDb(':memory:'), { slots: 3, configFile: f, settings: { slots: 3 }, tools: { list: async () => [], roles: async () => [] }, host: () => ({ cores: 12, memory: 16 * GB, load: 2.5 }) });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const u = p => `http://127.0.0.1:${server.address().port}${p}`;
  assert.deepEqual(await (await fetch(u('/api/config'))).json(), { paused: false, slots: 3, companions: {} });
  const r = await fetch(u('/api/config'), { method: 'POST', body: JSON.stringify({ paused: true }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).paused, true);
  assert.equal((await fetch(u('/api/config'), { method: 'POST', body: JSON.stringify({ slots: -1 }) })).status, 400);
  const s = await (await fetch(u('/api/stats'))).json();
  assert.deepEqual(s.host, { cores: 12, memory: 16 * GB, load: 2.5, advice: { slots: 8, limit: 'memory' } });
  assert.equal(s.paused, true);
  server.close();
});

test('the engine starts with the settings of its config file, total slots included', async () => {
  const { loadConfig } = await import('../src/config.mjs');
  const f = cfgFile({ slots: 6, paused: true, companions: { logins: 'claude-swap' } });
  const cfg = loadConfig(f);
  const server = createApi(openDb(':memory:'), { slots: cfg.slots, configFile: f, settings: cfg, tools: { list: async () => [], roles: async () => [] } });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  try { assert.deepEqual(await (await fetch(`http://127.0.0.1:${server.address().port}/api/config`)).json(), { paused: true, slots: 6, companions: { logins: 'claude-swap' } }); }
  finally { server.close(); }
});
