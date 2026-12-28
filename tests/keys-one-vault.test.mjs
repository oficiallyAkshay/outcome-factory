// One way for a job to get keys: a cell job gets every key of the one vault the cell reads, with no list of names and no map of
// who may have which key. The engine passes no key along. All values here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once, EventEmitter } from 'node:events';
import { keyProvider } from '../cell/receiver/keys.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';
import { remoteCall, optionalFlagIn } from '../adapters/agent/remote.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { assertValid } from '../src/schema.mjs';

const VAULT = 'v'.repeat(26);
// Item titles: a variable name is a key; anything else (a login, an App, a note) is not.
const ITEMS = {
	BUILD_KEY: 'value-build', DEPLOY_TOKEN: 'value-deploy', LOGIN_A: 'value-login-a', 'Reader App': 'value-app',
	'a note': 'value-note', CELL_TOKEN: 'value-cell', SERVICE_TOKEN: 'service-token-value', EMPTY: undefined,
};

// A fake 1Password Connect server: the list of a vault, one item by id, and /health. `down` makes every vault read fail.
async function connect(t, { items = ITEMS, shared } = {}) {
	const state = { down: false };
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://connect');
		const send = (status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); };
		if (req.headers.authorization !== 'Bearer connect-value') return send(401, {});
		if (url.pathname === '/health') return send(200, {});
		if (state.down) return send(503, {});
		const base = `/v1/vaults/${VAULT}/items`;
		const all = { ...items, ...(shared && { [shared.title]: null }) };
		if (url.pathname === base) {
			const filter = url.searchParams.get('filter');
			const title = filter ? /^title eq "(.*)"$/.exec(filter)[1] : null;
			return send(200, Object.keys(all).filter(n => title === null || n === title).map(n => ({ id: encodeURIComponent(n), title: n })));
		}
		const id = decodeURIComponent(url.pathname.slice(base.length + 1));
		if (shared && id === shared.title) return send(200, { title: id, fields: Object.entries(shared.fields).map(([label, value]) => ({ label, value })) });
		return send(200, { title: id, fields: all[id] === undefined ? [] : [{ id: 'credential', value: all[id] }] });
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { state, env: { OP_CONNECT_HOST: `http://127.0.0.1:${server.address().port}`, OP_CONNECT_TOKEN: 'connect-value', OP_VAULT: VAULT } };
}

const OWN = { CELL_TOKEN: 'service-token-value', CELL_LOGIN_ITEMS: 'LOGIN_A', CELL_GH_READ_APPS: JSON.stringify({ reader: 'Reader App' }) };

test('a cell reads every key of its vault with no list: each item titled with a variable name, never its own sign-ins', async t => {
	const { env } = await connect(t);
	const keys = await keyProvider({ ...env, ...OWN }).all();
	// LOGIN_A is a login of the cell, CELL_TOKEN never a key, SERVICE_TOKEN holds the cell's own token, EMPTY has no value.
	assert.deepEqual(keys, { BUILD_KEY: 'value-build', DEPLOY_TOKEN: 'value-deploy' });
	// One shared item: each field with a variable name is a key too.
	const one = await connect(t, { items: { OTHER_KEY: 'value-other' }, shared: { title: 'Shared', fields: { SHARE_KEY: 'value-share', 'not a name': 'value-x' } } });
	assert.deepEqual(await keyProvider({ ...one.env, OP_ITEM: 'Shared' }).all(), { OTHER_KEY: 'value-other', SHARE_KEY: 'value-share' });
});

test('a cell with no vault settings reads no keys; a vault that cannot be read is a named fault, never an empty set', async t => {
	assert.deepEqual(await keyProvider({ PATH: '/bin', BUILD_KEY: 'value-in-env' }).all(), {});
	const { env, state } = await connect(t);
	state.down = true;
	await assert.rejects(keyProvider(env).all(), e => /the vault .* could not be read: the key server answered 503/.test(e.message) && !/value-/.test(e.message));
});

async function service(t, keys, own = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-vault-'));
	const program = "process.stdout.write(JSON.stringify({ result: JSON.stringify(Object.keys(process.env).filter(k => /^[A-Z_]+$/.test(k) && process.env[k].startsWith('value-')).sort()) }))";
	const s = createService({
		config: { stateDir: path.join(dir, 'state'), scratch: dir, slots: 1, service: { repos: {} } }, token: 'service-token', keys,
		checkouts: { prepare: async () => ({ dir, env: {}, finish: async () => ({}) }) },
		env: { PATH: process.env.PATH, TMPDIR: dir, ...own }, command: [process.execPath, '-e', program, '--'], health: async () => [], preflight: async () => [],
	});
	s.server.listen(0, '127.0.0.1');
	await once(s.server, 'listening');
	t.after(async () => { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	return body => fetch(`http://127.0.0.1:${s.server.address().port}/run`, { method: 'POST', headers: { authorization: 'Bearer service-token' }, body: JSON.stringify({ kind: 'judgment', prompt: 'p', ...body }) }).then(r => r.json());
}

test('every job gets every key of the vault, for any repository and for a call', async t => {
	const { env } = await connect(t);
	const run = await service(t, keyProvider({ ...env, ...OWN }));
	for (const body of [{ repo: 'app', branch: 'work', address: 'acme/app' }, { repo: 'tool', branch: 'work', address: 'other/tool' }, {}]) {
		const a = await run(body);
		assert.deepEqual(JSON.parse(a.result), ['BUILD_KEY', 'DEPLOY_TOKEN'], JSON.stringify(body));
	}
});

test('a GitHub token in the vault never takes the place of the cell\'s own sign-in', async t => {
	const { env } = await connect(t, { items: { BUILD_KEY: 'value-build', GITHUB_TOKEN: 'value-vault-item' }, shared: { title: 'Shared', fields: { GH_TOKEN: 'value-vault-field', SHARE_KEY: 'value-share' } } });
	const keys = keyProvider({ ...env, OP_ITEM: 'Shared' });
	assert.deepEqual(await keys.all(), { BUILD_KEY: 'value-build', SHARE_KEY: 'value-share' });
	// The job holds the cell's own token, which does not start with "value-", so the vault's is not in the list.
	const run = await service(t, { ...keys, all: async () => ({ BUILD_KEY: 'value-build', GH_TOKEN: 'value-vault-field' }) }, { GH_TOKEN: 'own-sign-in' });
	assert.deepEqual(JSON.parse((await run({ repo: 'app', branch: 'work', address: 'acme/app' })).result), ['BUILD_KEY']);
});

test('a job on a cell whose vault cannot be read fails and says why', async t => {
	const { env, state } = await connect(t);
	const run = await service(t, keyProvider(env));
	state.down = true;
	const a = await run({ repo: 'app', branch: 'work', address: 'acme/app' });
	assert.equal(a.exitCode, 1);
	assert.match(a.reason, /^the keys could not be read: the vault .* could not be read: the key server answered 503$/);
});

test('the sheet says vault true only when the cell is set to read one and a read works or last worked', async t => {
	const at = env => sheet({ env, platform: 'linux', vault: () => keyProvider(env).readable() });
	assert.equal((await at({})).vault, false, 'no vault settings');
	assert.equal((await at({ CELL_SHEET: JSON.stringify({ vault: true }) })).vault, false, 'a flag does not make a vault');
	const { env, state } = await connect(t);
	assert.equal((await at(env)).vault, true);
	state.down = true;
	assert.equal((await at(env)).vault, false, 'set, but no read has worked');
	// The provider of a running cell keeps its last read: a read that worked stays true through a short fault.
	state.down = false;
	const provider = keyProvider(env);
	await provider.all();
	state.down = true;
	assert.equal((await sheet({ env, platform: 'linux', vault: () => provider.readable() })).vault, true);
	await provider.all().catch(() => {});
	assert.equal(await provider.readable(), false, 'after a failed read the vault is false until a read works again');
});

test('no job command line carries --secret-env, and the flag is not one the engine adds', async () => {
	const spawned = [];
	const spawner = (cmd, args, opts) => {
		spawned.push({ args, env: opts.env });
		const c = new EventEmitter(); c.pid = 0; c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
		c.stdin = Object.assign(new EventEmitter(), { end: () => setImmediate(() => { c.stdout.emit('data', 'ok'); c.emit('close', 0); }) });
		return c;
	};
	assert.equal(await remoteCall({ cmd: ['jobs-vault'], repo: 'site', branch: 'b', prompt: 'p', timeoutMs: 60_000, host: 'https://cell.example', vars: { OF_LIMITER_URL: 'http://limiter.example' }, secrets: { SERVICE_KEY: 'value-old' }, spawner }), 'ok');
	assert.ok(!spawned[0].args.includes('--secret-env'));
	assert.equal(spawned[0].env.SERVICE_KEY, undefined, 'no key goes along');
	assert.equal(spawned[0].env.OF_LIMITER_URL, 'http://limiter.example', 'the limiter address still reaches the command');
	assert.equal(optionalFlagIn('[cell] unknown argument --secret-env'), null);
});

test('a settings file that still holds repoSecrets loads, and the grant is ignored', async () => {
	const grant = [{ env: 'SERVICE_KEY', vault: 'Shared', item: 'Test sign-in', field: 'key' }];
	assert.doesNotThrow(() => assertValid('config', { adapters: { agent: { secretVaults: ['Shared'], repoSecrets: { site: grant } } } }));
	let env;
	const run = async (cmd, args, opts) => { env = opts.env; return `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: {"status":"done","result":"ok"}', total_cost_usd: 0, usage: {} })}\n`; };
	const agent = cliAgent({ run, secretVaults: ['Shared'] }, { secretReader: async () => assert.fail('no item is read for a grant') });
	await agent.run({ step: { id: 'a' }, index: 'i.md', ticket: { id: 'T-1', title: 't' }, outputs: {} });
	assert.equal(env.SERVICE_KEY, undefined);
});
