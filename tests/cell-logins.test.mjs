// The cell's logins by name (cell/receiver/login-items.mjs) against a fake 1Password Connect server and a fake account switcher.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startLogins, hostAllowed, MAX_WAIT_MS } from '../cell/receiver/login-items.mjs';
import { keyProvider } from '../cell/receiver/keys.mjs';
import { createService, jobEnv } from '../cell/receiver/index.mjs';

const MAIN = fileURLToPath(new URL('../cell/receiver/main.mjs', import.meta.url));
const VAULT = 'v'.repeat(26);
const ITEMS = { LOGIN_C: 'value-login-c', LOGIN_A: 'value-login-a', LOGIN_B: 'value-login-b' };
const ORDER = 'LOGIN_C, LOGIN_A,LOGIN_B';

// One item per key; `items` can change while it runs. A string in `broken` is answered in place of that item's JSON.
async function connect(t, items = { ...ITEMS }, { port = 0, broken = {} } = {}) {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url, 'http://connect');
		const send = (status, body) => { res.writeHead(status); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
		if (req.headers.authorization !== 'Bearer connect-value') return send(401, {});
		if (url.pathname === '/health') return send(200, {});
		const base = `/v1/vaults/${VAULT}/items`;
		if (url.pathname === base) {
			const filter = url.searchParams.get('filter');
			if (!filter) return send(200, [...Object.keys(items), ...Object.keys(broken)].map(n => ({ id: n, title: n }))); // the whole vault
			const title = /^title eq "(.*)"$/.exec(filter)[1];
			return send(200, title in items || title in broken ? [{ id: title }] : []);
		}
		const id = decodeURIComponent(url.pathname.slice(base.length + 1));
		// The first names answer last, so the order cannot come from the answers.
		return setTimeout(() => send(200, broken[id] ?? { fields: [{ id: 'credential', value: items[id] }] }), id === 'LOGIN_C' ? 40 : 0);
	});
	server.listen(port, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { items, env: { OP_CONNECT_HOST: `http://127.0.0.1:${server.address().port}`, OP_CONNECT_TOKEN: 'connect-value', OP_VAULT: VAULT } };
}

const cswap = (code = () => 0) => {
	const calls = [];
	return { calls, tokens: () => calls.filter(c => c.args[0] === 'add-token').map(c => c.input.trim()), exec: async (cmd, args, o) => { calls.push({ args, input: o.input, env: o.env }); return { code: code(args), stdout: '', stderr: `echo ${o.input}` }; } };
};
// Waits that a test lets go one at a time.
const gate = () => {
	const waits = [];
	let release, arrived, next = new Promise(r => (arrived = r));
	return { waits, wait: ms => { waits.push(ms); const p = new Promise(r => (release = r)); arrived(); return p; }, reached: () => next, go: () => { next = new Promise(r => (arrived = r)); release(); } };
};
const settled = async login => { while (!login.ok) await new Promise(r => setTimeout(r, 5)); };
const noValue = text => assert.doesNotMatch(String(text), /value/);

test('the logins are read by name and handed over in the listed order', async t => {
	const { env } = await connect(t);
	const c = cswap(), logs = [];
	const login = await startLogins({ env: { ...env, CELL_LOGIN_ITEMS: ORDER, CELL_CLAUDE_TOKENS: 'old-one', CELL_ACCOUNT_EXPORT: 'old-two' }, exec: c.exec, log: l => logs.push(l) });
	assert.deepEqual([login.ok, login.accounts], [true, 3]);
	assert.deepEqual(c.tokens(), ['value-login-c', 'value-login-a', 'value-login-b']);
	assert.deepEqual(c.calls.slice(0, 3).map(x => x.args.at(-1)), ['1', '2', '3']);
	assert.ok(!/value-login|old-/.test(JSON.stringify(c.calls.map(x => [x.args, x.env]))));
	noValue(logs.join('\n'));
});

test('one missing login: none is imported, its name is given, and a later read brings them all in order', async t => {
	const { env, items } = await connect(t, { LOGIN_C: ITEMS.LOGIN_C, LOGIN_B: ITEMS.LOGIN_B });
	const c = cswap(), g = gate(), logs = [];
	const login = await startLogins({ env: { ...env, CELL_LOGIN_ITEMS: ORDER }, exec: c.exec, wait: g.wait, log: l => logs.push(l) });
	assert.deepEqual([login.ok, login.why, c.calls.length], [false, 'login LOGIN_A is missing', 0]);
	for (let i = 0; i < 6; i++) { await g.reached(); g.go(); }
	await g.reached();
	assert.deepEqual(g.waits, [2000, 4000, 8000, 16_000, 32_000, MAX_WAIT_MS, MAX_WAIT_MS]);
	assert.equal(c.calls.length, 0);
	items.LOGIN_A = ITEMS.LOGIN_A;
	g.go();
	await settled(login);
	assert.deepEqual(c.tokens(), ['value-login-c', 'value-login-a', 'value-login-b']);
	noValue(logs.join('\n'));
});

test('a key server that comes up late is read once it answers', async t => {
	const first = http.createServer().listen(0, '127.0.0.1');
	await once(first, 'listening');
	const { port } = first.address();
	await new Promise(r => first.close(r));
	const c = cswap(), g = gate();
	const login = await startLogins({ env: { OP_CONNECT_HOST: `http://127.0.0.1:${port}`, OP_CONNECT_TOKEN: 'connect-value', OP_VAULT: VAULT, CELL_LOGIN_ITEMS: 'LOGIN_A LOGIN_B' }, exec: c.exec, wait: g.wait });
	assert.deepEqual([login.ok, login.why], [false, 'login LOGIN_A could not be read; login LOGIN_B could not be read']);
	await connect(t, undefined, { port });
	await g.reached();
	g.go();
	await settled(login);
	assert.deepEqual(c.tokens(), ['value-login-a', 'value-login-b']);
});

test('no reason or log line holds a value: a torn answer, two logins in one item, a token in place of a name, a refused import', async t => {
	const { env } = await connect(t, { ...ITEMS, TWO: 'value-x,value-y' }, { broken: { TORN: 'value-torn {' } });
	const logs = [];
	const why = async (names, exec = cswap().exec) => (await startLogins({ env: { ...env, CELL_LOGIN_ITEMS: names }, exec, wait: () => new Promise(() => {}), log: l => logs.push(l) })).why;
	assert.equal(await why('LOGIN_A TORN'), 'login TORN could not be read');
	assert.equal(await why('TWO LOGIN_A'), 'login TWO must hold exactly one login');
	assert.equal(await why(['sk-', 'ant-0123456789'].join('')), 'login [redacted] is missing');
	assert.equal(await why('LOGIN_A LOGIN_B', cswap(a => (a.at(-1) === '2' ? 3 : 0)).exec), 'cswap add-token exit 3 for token 2 of 2');
	assert.equal(logs.length, 4);
	noValue(logs.join('\n'));
	assert.ok(!logs.join('\n').includes('sk-ant'));
});

test('plain http is only for the private network', async () => {
	const suffix = ['railway', 'internal'].join('.'); // Railway's own suffix, no machine's name
	for (const ok of ['https://keys.example.invalid', `http://connect.${suffix}:8080`, 'http://127.0.0.1:1']) assert.equal(hostAllowed(ok), true, ok);
	for (const no of ['http://keys.example.invalid', `http://a.${suffix}.example.invalid`, `http://x${suffix}`, `http://a.${suffix}@example.invalid`, `connect.${suffix}:8080`, undefined]) assert.equal(hostAllowed(no), false, String(no));
	const login = await startLogins({ env: { OP_CONNECT_HOST: 'http://keys.example.invalid', OP_CONNECT_TOKEN: 'x', OP_VAULT: VAULT, CELL_LOGIN_ITEMS: 'A' }, provider: { kind: 'connect', load: () => assert.fail('read') } });
	assert.match(login.why, /must be https/);
});

test('without the list the old variables work as before', async () => {
	for (const blank of [undefined, '', ' , ']) {
		const c = cswap();
		assert.deepEqual(await startLogins({ env: { CELL_LOGIN_ITEMS: blank, CELL_CLAUDE_TOKENS: 'one,two' }, exec: c.exec }), { ok: true, accounts: 2, secrets: [] });
		assert.deepEqual(c.tokens(), ['one', 'two']);
	}
	const c = cswap();
	assert.equal((await startLogins({ env: { CELL_ACCOUNT_EXPORT: '{"accounts":[{"number":4}]}' }, exec: c.exec })).ok, true);
	assert.deepEqual(c.calls.map(x => x.args[0]), ['import', 'switch']);
});

test('logins from the cell\'s own variables leave its environment', async () => {
	const env = { PATH: '/bin', LOGIN_A: 'value-a', CELL_LOGIN_ITEMS: 'LOGIN_A' };
	const c = cswap();
	assert.equal((await startLogins({ env, exec: c.exec })).ok, true);
	assert.deepEqual([c.tokens(), env.LOGIN_A, c.calls[0].env.LOGIN_A], [['value-a'], undefined, undefined]);
	assert.deepEqual(jobEnv(env), { PATH: '/bin' });
});

test('a repository key with commas reaches the job unchanged, and a login never leaves in an answer or a log line', async t => {
	const list = 'value-one,value-two, value-three';
	const { env } = await connect(t, { BENCH_LOGINS: list });
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-logins-'));
	const secrets = [], logs = [];
	const program = "const fs = require('fs'); fs.writeFileSync(process.env.TMPDIR + '/seen', process.env.BENCH_LOGINS); process.stdout.write(JSON.stringify({ result: 'the login is value-login-a' }))";
	const checkouts = { prepare: async () => ({ dir, env: {}, finish: async () => ({ pushRefused: 'no', patch: '+value-login-a' }) }) };
	const service = createService({
		config: { stateDir: path.join(dir, 'state'), scratch: dir, slots: 1, service: { repos: { app: 'acme/app' } } }, token: 'service-token', checkouts, keys: keyProvider(env), secrets,
		env: { PATH: process.env.PATH, TMPDIR: dir }, command: [process.execPath, '-e', program, '--'], health: async () => { throw new Error('value-login-a'); }, preflight: async () => [], log: l => logs.push(l),
	});
	secrets.push('value-login-a'); // read after the service was made, as with a late key server
	service.server.listen(0, '127.0.0.1');
	await once(service.server, 'listening');
	t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const at = `http://127.0.0.1:${service.server.address().port}`;
	const r = await fetch(`${at}/run`, { method: 'POST', headers: { authorization: 'Bearer service-token' }, body: JSON.stringify({ kind: 'judgment', prompt: 'p', repo: 'app', branch: 'work' }) });
	const answer = await r.json();
	assert.equal(fs.readFileSync(path.join(dir, 'seen'), 'utf8'), list);
	assert.deepEqual([answer.result, answer.patch], ['the login is [redacted]', '+[redacted]']);
	noValue(await (await fetch(`${at}/health`)).text());
	noValue(logs.join('\n'));
});

// The real start (main.mjs) as its own process. Only its login reasons are looked at: this machine need not have the cell's tools.
async function cell(t, env) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-main-'));
	const bin = path.join(dir, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, 'cswap'), `#!/bin/sh\necho "$@" >> '${dir}/calls'\nif [ "$1" = add-token ]; then /bin/cat >> '${dir}/tokens'; fi\n`, { mode: 0o755 });
	const child = spawn(process.execPath, [MAIN], { env: { PATH: bin, HOME: dir, CELL_TOKEN: 'service-token', CELL_HOST: '127.0.0.1', CELL_SCRATCH: path.join(dir, 'scratch'), POOLSHARK_STATE_DIR: path.join(dir, 'state'), ...env } });
	const gone = once(child, 'exit');
	const stop = () => { child.kill('SIGKILL'); return gone; };
	t.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });
	return { dir, child, stop };
}

test('the started cell: 503 names the missing login; with all of them it hands them over and names no login fault', async t => {
	const probe = http.createServer().listen(0, '127.0.0.1');
	await once(probe, 'listening');
	const { port } = probe.address();
	await new Promise(r => probe.close(r));
	for (const [names, missing] of [['LOGIN_C LOGIN_GONE', true], [ORDER, false]]) {
		const { env } = await connect(t);
		const { dir, child, stop } = await cell(t, { ...env, CELL_LOGIN_ITEMS: names, PORT: String(port) });
		let out = '';
		for (const s of [child.stdout, child.stderr]) s.on('data', d => (out += d));
		while (!out.includes('listening')) { assert.equal(child.exitCode, null, out); await new Promise(r => setTimeout(r, 20)); }
		const r = await fetch(`http://127.0.0.1:${port}/health`);
		const { failed } = await r.json();
		const logins = failed.filter(f => /login/i.test(f));
		assert.equal(r.status, 503);
		assert.deepEqual(logins, missing ? ['the Claude login failed: login LOGIN_GONE is missing'] : []);
		assert.equal(fs.existsSync(path.join(dir, 'tokens')) ? fs.readFileSync(path.join(dir, 'tokens'), 'utf8') : '', missing ? '' : 'value-login-c\nvalue-login-a\nvalue-login-b\n');
		assert.match(fs.readFileSync(path.join(dir, 'state', 'cell-poolshark.json'), 'utf8'), /"cswapPath"/);
		noValue(out + JSON.stringify(failed));
		await stop();
	}
});

test('a login item may have spaces in its title, and OP_ITEM does not hide it', async t => {
	const { env } = await connect(t, { 'Login one': 'value-one', 'Login two': 'value-two' });
	const c = cswap();
	const login = await startLogins({ env: { ...env, OP_ITEM: 'Shared', CELL_LOGIN_ITEMS: 'Login two,Login one' }, exec: c.exec });
	assert.equal(login.ok, true);
	assert.deepEqual(c.tokens(), ['value-two', 'value-one']);
});

test('the title of an item is the name of its key: an item with another title and a login of the cell are no key', async t => {
	const { env, items } = await connect(t, { 'Project token': 'value-p', LOGIN_A: 'value-login-a', PLAIN: 'value-plain', LIST: 'value-two,value-one' });
	const all = () => keyProvider({ ...env, CELL_LOGIN_ITEMS: 'LOGIN_A', CELL_KEY_ITEMS: JSON.stringify({ PROJECT: 'Project token' }) }).all();
	assert.deepEqual(await all(), { PLAIN: 'value-plain', LIST: 'value-two,value-one' }, 'CELL_KEY_ITEMS is read no more');
	delete items.PLAIN;
	assert.deepEqual(await all(), { LIST: 'value-two,value-one' }, 'a key taken out of the vault is gone at the next job');
});
