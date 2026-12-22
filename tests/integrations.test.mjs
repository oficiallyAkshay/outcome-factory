import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { install } from '../src/setup.mjs';
import { buildEngine } from '../src/engine.mjs';
import { integrations } from '../src/integrations.mjs';
import { cswapAccounts } from '../adapters/accounts/cswap.mjs';
import { accountPool } from '../adapters/accounts/index.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { createApi } from '../src/api.mjs';
import { open as openDb } from '../src/db.mjs';

const login = (number, pct, usageStatus = 'ok') => ({ number, usageStatus, usage: { sevenDay: { pct } } });
const listing = (...a) => async () => JSON.stringify({ accounts: a });

test('cswap with two logins: the run uses the one with the most room, through cswap run', async () => {
  const accounts = await cswapAccounts({ run: listing(login(1, 90), login(2, 10), login(3, 0, 'error')) });
  assert.deepEqual(accounts.map(a => a.name), ['cswap-1', 'cswap-2']);
  const calls = [];
  const agent = cliAgent({ env: accountPool({ accounts, db: openDb(':memory:') }).env, run: async (cmd, args) => { calls.push([cmd, ...args.slice(0, 3)]); return '{"type":"result","result":"ok"}'; } });
  await agent.complete('hi');
  assert.deepEqual(calls[0].slice(0, 4), ['cswap', 'run', '2', '--']);
});

test('cswap absent, broken or with one login: no pool, the CLI keeps its own login', async () => {
  assert.equal(await cswapAccounts({ run: async () => { throw new Error('ENOENT'); } }), null);
  assert.equal(await cswapAccounts({ run: async () => 'not json' }), null);
  assert.equal(await cswapAccounts({ run: listing(login(1, 0)) }), null);
});

test('integrations list what is installed, and install runs only the fixed command', async () => {
  const ran = [];
  const have = new Set();
  const tools = integrations({ os: 'darwin', run: async (c, a) => {
    if (!a.length || a[0] === '--version' || a[0] === 'help') { if (!have.has(c)) throw new Error('ENOENT'); return ''; }
    ran.push([c, ...a].join(' ')); have.add('poolshark'); return '';
  } });
  assert.deepEqual((await tools.list()).map(t => [t.id, t.installed]), [['swarmjanitor', false], ['claude-swap', false], ['poolshark', false]]);
  assert.equal((await tools.install('poolshark')).installed, true);
  assert.deepEqual(ran, ['npm install -g poolshark']);
  await assert.rejects(tools.install('swarmjanitor'), { status: 409 });
  await assert.rejects(tools.install('rm'), { status: 404 });
});

test('an install needs the token, and a page from another origin cannot start one', async () => {
  let installs = 0;
  const server = createApi(openDb(':memory:'), { token: 's', tools: { list: async () => [], install: async () => ({ n: ++installs }) } });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}/api/integrations/poolshark/install`;
  const auth = { authorization: 'Bearer s' };
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...auth, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...auth, origin: new URL(url).origin } })).status, 200);
  assert.equal(installs, 1);
  server.close();
});

test('a missing optional tool is a hint, never a failed install', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-opt-'));
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ tools: 'tools.json' }));
  writeFileSync(join(dir, 'tools.json'), JSON.stringify([{ name: 'nope', optional: true, install: 'get it' }, { name: 'elsewhere', os: 'no-such-os' }]));
  const r = await install(dir, { home: dir, service: false, run: async () => { throw new Error('ENOENT'); } });
  assert.deepEqual(r.tools.map(t => [t.name, t.ok, t.missing]), [['nope', true, true]]);
  assert.equal(r.ok, true);
  rmSync(dir, { recursive: true, force: true });
});

// An agent that is never really started: the call fails after the accounts are picked.
const noAgent = { run: async () => { throw new Error('no agent here'); } };
const engineCfg = accounts => ({ adapters: { agent: noAgent, ...(accounts && { accounts }) }, runbooks: {}, workflows: {}, base: process.cwd(), db: join(tmpdir(), 'x.db') });

test('cswap is read only when the config names no accounts', async () => {
  let reads = 0;
  const detect = async () => (reads++, null);
  await (await buildEngine(engineCfg([]), { detect })).adapters.agent.complete('hi').catch(() => {});
  assert.equal(reads, 0);
  await (await buildEngine(engineCfg(), { detect })).adapters.agent.complete('hi').catch(() => {});
  assert.equal(reads, 1);
});

test('a job that only checks a wait reads no accounts', async () => {
  let reads = 0;
  const detect = async () => (reads++, null);
  const { adapters } = await buildEngine(engineCfg(), { detect });
  assert.equal(reads, 0, 'building the engine reads no accounts');
  await adapters.agent.complete('hi').catch(() => {});
  await adapters.agent.complete('hi').catch(() => {});
  assert.equal(reads, 1, 'the first agent call reads them, once');
});

test('the companions chosen in the app set the agent preset and the accounts pool', async () => {
  let reads = 0;
  const detect = async () => (reads++, null);
  const cfg = (companions, adapters = {}) => ({ ...engineCfg(), adapters: { ...adapters }, companions });
  const other = await buildEngine(cfg({ logins: 'some-other-tool' }), { detect });
  await other.adapters.agent.complete('hi').catch(() => {});
  assert.equal(reads, 0, 'a logins choice other than claude-swap reads no cswap accounts');
  await (await buildEngine(cfg({ logins: 'claude-swap' }), { detect })).adapters.agent.complete('hi').catch(() => {});
  assert.equal(reads, 1, 'claude-swap keeps the cswap pool');
  assert.equal((await buildEngine(cfg({ agent: 'codex' }), { detect })).adapters.agent.name, 'codex');
  assert.equal((await buildEngine(cfg({ agent: 'codex' }, { agent: { preset: 'gemini-cli' } }), { detect })).adapters.agent.name, 'gemini-cli', 'an adapters key wins');
});

test('every repository keeps its worktrees under one parent folder beside the database', async () => {
  const db = join(tmpdir(), 'of-wt-parent', 'of.db');
  const repos = { a: { path: '/repos/a' }, b: { path: '/repos/b' } };
  const { adapters } = await buildEngine({ adapters: { repos, accounts: [] }, runbooks: {}, workflows: {}, base: process.cwd(), db }, { detect: async () => [] });
  const parent = join(tmpdir(), 'of-wt-parent', 'worktrees.noindex');
  assert.equal(adapters.agent.dir({ run: 'T-1#1', ticket: { repo: 'a' } }), join(parent, 'a', 'T-1-1'));
  assert.equal(adapters.agent.dir({ run: 'T-2#1', ticket: { repo: 'b' } }), join(parent, 'b', 'T-2-1'));
});
