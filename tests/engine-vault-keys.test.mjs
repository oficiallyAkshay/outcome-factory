// A step on the engine machine gets every key of the vaults the config allows (adapters.agent.secretVaults), by the same rule as a
// cell job (cell/receiver/keys.mjs). One vault listing per run at most, shared for a few minutes; an unreadable vault fails the step
// with its name. All values here are made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { vaultKeys, VAULT_TTL } from '../adapters/agent/vault-keys.mjs';
import { addSecretNames } from '../adapters/agent/push-guard.mjs';
import { isKey } from '../cell/receiver/keys.mjs';
import { opReader, mask, forget, forgetLimit, MASK, TOKEN_VAR } from '../src/secrets.mjs';

const result = text => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0, usage: {} })}\n`;
const done = () => result('RESULT: {"status":"done","result":"ok"}');
const ticket = { id: 'T-1', title: 'Use the keys' };
const credential = v => [{ id: 'credential', label: 'credential', value: v }];
const password = v => [{ id: 'password', purpose: 'PASSWORD', label: 'password', value: v }];
// Item titles: a variable name is a key; a login, a note, a name the rule keeps from a job and an empty item are not.
const VAULT = {
  BUILD_KEY: credential('value-build-1111'), DEPLOY_TOKEN: password('value-deploy-2222'), 'Reader login': password('value-login-3333'),
  CELL_TOKEN: credential('value-cell-4444'), OP_CONNECT_TOKEN: credential('value-op-5555'), ANTHROPIC_API_KEY: credential('value-an-6666'),
  CLAUDE_CODE_OAUTH_TOKEN: credential('value-oauth-7777'), '9_LEADS': credential('value-digit-8888'), EMPTY_KEY: [], SHORT: credential('abc'),
  GH_TOKEN: credential('value-gh-1212'), GITHUB_TOKEN: credential('value-github-1313'),
};
// A fake reader: one field of one item (a step's own `secrets`), and `vault`, the list of one vault with each kept item's fields.
function fakeReader(vaults = { Shared: VAULT }) {
  const seen = { lists: 0, gets: 0, down: false };
  const reader = async () => 'value-own-9999';
  reader.vault = async (vault, want) => {
    seen.lists++;
    if (seen.down) throw new Error(`1Password read refused: op could not read the vault ${vault}: connection reset`);
    return Object.entries(vaults[vault] ?? {}).filter(([t]) => want(t)).map(([title, fields]) => { seen.gets++; return { title, fields }; });
  };
  return { reader, seen };
}

beforeEach(() => { forget(); forgetLimit(); });

test('a step on the engine machine gets every key of each allowed vault, by the cell rule, and its own items win', async () => {
  let env;
  const run = async (cmd, args, opts) => { env = opts.env; return done(); };
  const { reader } = fakeReader({ Shared: VAULT, Builds: { BUILD_KEY: credential('value-second-vault'), SITE_KEY: credential('value-site-0000') } });
  const agent = cliAgent({ run, secretVaults: ['Shared', 'Builds'] }, { secretReader: reader });
  await agent.run({ run: 'r1', step: { id: 'a', secrets: [{ env: 'DEPLOY_TOKEN', vault: 'Shared', item: 'Deploy', field: 'key' }] }, index: 'i.md', ticket, outputs: {} });
  assert.equal(env.BUILD_KEY, 'value-build-1111', 'the credential field, and the first vault named wins a name both hold');
  assert.equal(env.SITE_KEY, 'value-site-0000', 'every allowed vault is read');
  assert.equal(env.DEPLOY_TOKEN, 'value-own-9999', 'the step\'s own item wins over a vault key of the same name');
  for (const name of ['Reader login', 'CELL_TOKEN', 'OP_CONNECT_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', '9_LEADS', 'EMPTY_KEY', 'SHORT', 'GH_TOKEN', 'GITHUB_TOKEN']) assert.equal(env[name], undefined, `${name} is no key`);
  // The rule is the cell's own: the names it keeps are exactly those isKey keeps.
  assert.deepEqual(Object.keys(VAULT).filter(isKey).sort(), ['BUILD_KEY', 'DEPLOY_TOKEN', 'EMPTY_KEY', 'SHORT']);
  assert.equal(mask('it used value-build-1111 and value-site-0000'), `it used ${MASK} and ${MASK}`, 'each value is masked in what leaves');
});

test('the password field gives the value when an item has no credential field', async () => {
  let env;
  const { reader } = fakeReader();
  const agent = cliAgent({ run: async (c, a, opts) => { env = opts.env; return done(); }, secretVaults: ['Shared'] }, { secretReader: reader });
  await agent.run({ run: 'r1', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  assert.equal(env.DEPLOY_TOKEN, 'value-deploy-2222');
});

test('a run lists a vault once, and runs within a few minutes share one listing', async () => {
  let at = 0;
  const { reader, seen } = fakeReader();
  const keys = vaultKeys({ vaults: ['Shared'], read: reader.vault, now: () => at });
  await keys('r1'); await keys('r1'); await keys('r2');
  assert.equal(seen.lists, 1);
  at += VAULT_TTL + 1;
  await keys('r1');
  assert.equal(seen.lists, 1, 'a run that listed already lists no more');
  await keys('r3');
  assert.equal(seen.lists, 2, 'a new run after the cache ends lists again');
  assert.ok(VAULT_TTL >= 60_000 && VAULT_TTL <= 15 * 60_000, 'a few minutes');
});

test('an unreadable vault fails the step with the vault named, starts no agent, and is not kept as an empty set', async () => {
  let started = false, env;
  const { reader, seen } = fakeReader();
  seen.down = true;
  const agent = cliAgent({ run: async (c, a, opts) => { started = true; env = opts.env; return done(); }, secretVaults: ['Shared'] }, { secretReader: reader });
  await assert.rejects(agent.run({ run: 'r1', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} }), e => /vault "Shared" could not be read/.test(e.message) && !/value-/.test(e.message));
  assert.equal(started, false);
  seen.down = false;
  await agent.run({ run: 'r1', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  assert.equal(env.BUILD_KEY, 'value-build-1111', 'the next try reads the vault again');
});

test('no allowed vault: nothing is listed and the step runs', async () => {
  const { reader, seen } = fakeReader();
  let env;
  await cliAgent({ run: async (c, a, opts) => { env = opts.env; return done(); } }, { secretReader: reader }).run({ run: 'r1', step: { id: 'a' }, index: 'i.md', ticket, outputs: {} });
  assert.equal(seen.lists, 0);
  assert.equal(env.BUILD_KEY, undefined);
});

test('the 1Password reader lists a vault with the service account token alone and reads each kept item with its values', async () => {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args[1] === 'list') return JSON.stringify([{ id: 'a1', title: 'BUILD_KEY' }, { id: 'a2', title: 'Reader login' }]);
    return JSON.stringify({ id: args[2], fields: credential('value-build-1111') });
  };
  const read = opReader({ env: { [TOKEN_VAR]: 'made-up-token', PATH: '/bin', HOME: '/h' }, run }).vault;
  assert.deepEqual(await read('Shared', isKey), [{ title: 'BUILD_KEY', fields: credential('value-build-1111') }]);
  assert.deepEqual(calls.map(c => c.args), [['item', 'list', '--vault', 'Shared', '--format', 'json'], ['item', 'get', 'a1', '--vault', 'Shared', '--format', 'json', '--reveal']], 'the login is never read');
  assert.equal(calls[0].opts.input, '', 'stdin is closed, so op never asks');
  assert.deepEqual(Object.keys(calls[0].opts.env).sort(), ['HOME', 'OP_BIOMETRIC_UNLOCK_ENABLED', TOKEN_VAR, 'PATH']);
  // No token: a plain refusal, and op is never started.
  const none = opReader({ env: {}, run: async () => assert.fail('op is not started') }).vault;
  const was = process.env[TOKEN_VAR];
  delete process.env[TOKEN_VAR];
  try { await assert.rejects(none('Shared', isKey), /no 1Password service account token is set/); } finally { if (was !== undefined) process.env[TOKEN_VAR] = was; }
  // A failed list never prints the token.
  const failed = opReader({ env: { [TOKEN_VAR]: 'made-up-token' }, run: async () => { throw new Error('op exited 1: bad token made-up-token'); } }).vault;
  await assert.rejects(failed('Shared', isKey), e => /could not read the vault Shared/.test(e.message) && !e.message.includes('made-up-token'));
});

test('a value that is the engine\'s own 1Password token never reaches a step', async () => {
  const was = process.env[TOKEN_VAR];
  process.env[TOKEN_VAR] = 'value-the-engine-token';
  try {
    const { reader } = fakeReader({ Shared: { SA_TOKEN: credential('value-the-engine-token'), BUILD_KEY: credential('value-build-1111') } });
    const got = await vaultKeys({ vaults: ['Shared'], read: reader.vault })('r1');
    assert.deepEqual(got, { BUILD_KEY: 'value-build-1111' });
  } finally { if (was === undefined) delete process.env[TOKEN_VAR]; else process.env[TOKEN_VAR] = was; }
});

test('the push guard of the session learns the names of the vault keys, so a push that holds one is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-vault-guard-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ remote: 'origin', secretEnv: ['OWN_KEY'] }));
    addSecretNames({ GIT_CONFIG_VALUE_0: dir }, ['BUILD_KEY', 'OWN_KEY']);
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(s.secretEnv, ['OWN_KEY', 'BUILD_KEY']);
    assert.equal(s.remote, 'origin', 'the rest of the settings stays');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
