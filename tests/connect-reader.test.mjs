// 1Password through Connect (src/secrets.mjs connectReader): a field, an item and a whole vault are read with HTTP calls and `op`
// is never started; with Connect down the read waits, names Connect and makes no direct read. All values here are made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { secretReaderOf, connectReader, connectFaults, onConnectFault, forget, forgetLimit, limitHeld, isEngineToken, readCounts } from '../src/secrets.mjs';
import { vaultKeys } from '../adapters/agent/vault-keys.mjs';

const TOKEN = ['made-up', 'connect', 'token-1234'].join('-'), HOST = 'http://connect.invalid:9';
const VAULT = 'Builds', VID = 'a'.repeat(26);
const ITEMS = [{ id: 'i1', title: 'SERVICE_KEY' }, { id: 'i2', title: 'a login' }];
const FULL = { i1: { title: 'SERVICE_KEY', fields: [{ id: 'credential', label: 'credential', value: 'made-up-service-value' }, { label: 'note', value: 'made-up-note\n' }] }, i2: { title: 'a login', fields: [] } };
const json = body => ({ ok: true, status: 200, json: async () => body });
function fakeConnect(seen = []) {
  return async (url, init) => {
    const u = new URL(url); seen.push(`${u.pathname}${u.search}`);
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    if (u.pathname === '/v1/vaults') return json([{ id: VID }]);
    if (u.pathname === `/v1/vaults/${VID}/items`) {
      const t = /title eq "(.*)"/.exec(u.searchParams.get('filter') ?? '')?.[1];
      return json(t ? ITEMS.filter(i => i.title === t) : ITEMS);
    }
    const id = u.pathname.split('/').pop();
    return FULL[id] ? json(FULL[id]) : { ok: false, status: 404, json: async () => ({}) };
  };
}
const opts = (extra = {}) => ({ connect: { host: HOST, tokenFile: '/nowhere/token' }, readFile: () => `${TOKEN}\n`, fetchImpl: fakeConnect(), ...extra });
beforeEach(() => { forget(); forgetLimit(); onConnectFault(null); });

test('a field, an item and a whole vault are read through Connect and op is never started', async () => {
  let ops = 0;
  const run = async () => { ops++; throw new Error('op started'); };
  const reader = secretReaderOf({ ...opts(), run });
  assert.equal(await reader({ vault: VAULT, item: 'SERVICE_KEY', field: 'note' }), 'made-up-note');
  assert.deepEqual(await reader.vault(VAULT, t => t === 'SERVICE_KEY'), [{ title: 'SERVICE_KEY', fields: FULL.i1.fields }]);
  assert.equal((await reader.vault(VAULT)).length, 2);
  const keys = await vaultKeys({ vaults: [VAULT], read: reader.vault })('run-1');
  assert.deepEqual(keys, { SERVICE_KEY: 'made-up-service-value' });
  assert.equal(ops, 0);
  assert.ok(Object.keys(readCounts()).length > 0);
  assert.ok(isEngineToken(TOKEN), 'the Connect token never goes to a step');
});

test('with Connect down the read waits, names Connect, raises one alarm and makes no direct read', async () => {
  let ops = 0, alarms = [];
  onConnectFault(a => alarms.push(a));
  const run = async () => { ops++; return ''; };
  const down = async () => { throw new Error(`connect refused ${TOKEN}`); };
  const reader = secretReaderOf({ ...opts({ fetchImpl: down }), run, now: () => 1_000_000 });
  const e = await reader({ vault: VAULT, item: 'x', field: 'y' }).catch(x => x);
  assert.match(e.message, /Connect/);
  assert.equal(e.retryAt, 1_060_000);
  assert.ok(!e.message.includes(TOKEN));
  await assert.rejects(reader.vault(VAULT), /Connect/);
  assert.equal(ops, 0);
  assert.equal(alarms[0].key, 'op-connect');
  assert.match(alarms[0].text, /Connect/);
  assert.ok(!alarms[0].text.includes(TOKEN));
  // A token file that cannot be read is the same wait.
  const nofile = secretReaderOf({ ...opts({ readFile: () => { throw new Error('no file'); } }), run });
  await assert.rejects(nofile({ vault: VAULT, item: 'x', field: 'y' }), /token file/);
  assert.equal(ops, 0);
});

test('reads inside the wait after a Connect fault make no call and raise no second alarm', async () => {
  let calls = 0, alarms = [], t = 1_000_000;
  onConnectFault(a => alarms.push(a));
  const down = async () => { calls++; throw new Error('fetch failed'); };
  const reader = secretReaderOf({ ...opts({ fetchImpl: down }), now: () => t });
  await assert.rejects(reader({ vault: VAULT, item: 'x', field: 'y' }), /Connect/);
  const first = calls;
  const e = await reader({ vault: VAULT, item: 'x', field: 'y' }).catch(x => x);
  await assert.rejects(reader.vault(VAULT), /Connect/);
  assert.equal(calls, first);
  assert.equal(e.retryAt, 1_060_000);
  assert.equal(alarms.length, 1);
  t = 1_060_001;
  await assert.rejects(reader({ vault: VAULT, item: 'x', field: 'y' }), /Connect/);
  assert.ok(calls > first);
  assert.equal(alarms.length, 2);
});

test('a held direct read limit does not hold a read through Connect', async () => {
  const { opReader } = await import('../src/secrets.mjs');
  const limited = opReader({ env: { OP_SERVICE_ACCOUNT_TOKEN: 'made-up-op-token' }, run: async () => { throw new Error('Too many requests, try again in 1 hour'); } });
  await assert.rejects(limited({ vault: VAULT, item: 'x', field: 'y' }), /limit/);
  assert.ok(limitHeld());
  assert.equal(await secretReaderOf(opts())({ vault: VAULT, item: 'SERVICE_KEY', field: 'note' }), 'made-up-note');
});

test('without the setting the CLI reader is used, and the setting is checked', async () => {
  let ran = false;
  const reader = secretReaderOf({ env: { OP_SERVICE_ACCOUNT_TOKEN: 'made-up-op-token' }, run: async () => { ran = true; return 'made-up-value\n'; } });
  assert.equal(await reader({ vault: VAULT, item: 'x', field: 'y' }), 'made-up-value');
  assert.ok(ran);
  assert.deepEqual(connectFaults(undefined), []);
  assert.deepEqual(connectFaults({ host: HOST, tokenFile: '/p' }), []);
  assert.equal(connectFaults({ host: 'nope', tokenFile: '/p' }).length, 1);
  assert.equal(connectFaults({ host: HOST }).length, 1);
  assert.equal(typeof connectReader, 'function');
});
