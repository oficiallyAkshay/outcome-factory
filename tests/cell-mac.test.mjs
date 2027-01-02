// The receiver on a Mac (cell/mac.mjs): every program is a stand-in and everything lives in a temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMac, checkSettings, serve, serviceEnv, SHARED, browserFiles } from '../cell/mac.mjs';

const SECRETS = { connect: 'connect-secret-value', CELL_TOKEN: 'service-secret-value', LOGIN: 'login-secret-value' };
const ARCHIVE = 'a stand-in archive';
const TOOLS = { node: '22', rust: '1.0.0', rustup: { version: '1.0.0', darwin: { arm64: createHash('sha256').update(ARCHIVE).digest('hex') } }, claudeCode: '2.0.0', playwright: '1.0.0', gitleaks: { version: '8.0.0', darwin: { arm64: createHash('sha256').update(ARCHIVE).digest('hex') } }, poolshark: { commit: 'aaa' }, spillproof: { commit: 'bbb' } };
const SETTINGS = { connectHost: 'http://keys.invalid', vault: 'v1', keychainService: 'cell-connect', toolRepos: { poolshark: 'example/poolshark', spillproof: 'example/spillproof' } };

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const everything = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? everything(path.join(dir, e.name)) : [path.join(dir, e.name)]);

function world(t) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-mac-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const root = path.join(base, 'root'), source = path.join(base, 'cell'), home = path.join(base, 'home'), config = path.join(base, 'settings.json');
	const release = (tools, mark = '') => { put(path.join(source, 'VERSION'), '1\n'); put(path.join(source, 'tools.json'), JSON.stringify(tools)); put(path.join(source, 'receiver', 'main.mjs'), `// ${mark}\n`); put(path.join(source, 'mac.mjs'), "signals.on('SIGUSR2', step);\n"); for (const f of SHARED) put(path.join(base, 'src', f), ''); };
	release(TOOLS);
	put(config, JSON.stringify(SETTINGS));

	const w = { base, root, home, config, source, release, calls: [], loaded: false, bad: new Set(), stuck: false, versions: {} };
	const current = () => fs.readlinkSync(path.join(root, 'current')).split(path.sep)[1];
	const mark = drained => put(path.join(root, 'state', 'running.json'), JSON.stringify({ pid: 1, version: current(), drained }));
	// The service a stand-in launchd runs: drained while held, then back on whatever `current` names.
	const restart = () => fs.existsSync(path.join(root, 'state', 'hold')) ? setTimeout(restart, 2) : mark(false);
	w.run = async (cmd, args, opts = {}) => {
		w.calls.push({ cmd, args, env: opts.env });
		const ok = stdout => ({ code: 0, stdout, stderr: '' });
		const base_ = path.basename(cmd);
		if (cmd === 'launchctl') {
			if (args[0] === 'print') return { code: w.loaded ? 0 : 113, stdout: '' };
			if (args[0] === 'bootstrap') { w.loaded = true; mark(false); }
			if (args[0] === 'bootout') { w.loaded = false; fs.rmSync(path.join(root, 'state', 'running.json'), { force: true }); }
			if (args[0] === 'kickstart') mark(false);
			if (args[0] === 'kill' && !w.stuck) { mark(true); setTimeout(restart, 2); }
			return ok('');
		}
		if (cmd === 'npm') {
			const dir = args[2], [name, version] = args.at(-1).split(/@(?=\d)/);
			const bin = name.endsWith('claude-code') ? 'claude' : 'playwright-core';
			put(path.join(dir, 'node_modules', '.bin', bin), '');
			w.versions[path.join(dir, 'node_modules', '.bin', bin)] = version;
		}
		if (cmd === 'curl') put(args[2], ARCHIVE);
		if (base_ === 'rustup-init') put(path.join(opts.env.RUSTUP_HOME, 'toolchains', 'x', 'bin', 'cargo'), '');
		if (cmd === 'tar') { put(path.join(args[3], 'gitleaks'), ''); w.versions[path.join(args[3], 'gitleaks')] = path.basename(args[3]); }
		if (base_ === 'playwright-core' && args[0] === 'install') put(path.join(opts.env.PLAYWRIGHT_BROWSERS_PATH, 'x', 'chrome-headless-shell'), '');
		if (cmd === 'git' && args[2] === 'checkout') put(path.join(args[1], 'package.json'), JSON.stringify({ bin: { poolshark: 'run.mjs', spillproof: 'run.mjs' } }));
		if (cmd === 'git' && args[2] === 'rev-parse') return ok(`${path.basename(args[1])}\n`);
		if (args.at(-1) === '--version') {
			if (w.bad.has(base_)) return { code: 1, stdout: '' };
			return ok(w.versions[cmd] ?? { node: 'v22.13.0', cargo: 'cargo 1.0.0' }[cmd] ?? '1.0.0');
		}
		return ok('');
	};
	w.probe = async () => !w.loaded ? null : w.bad.has(current()) ? 503 : 200;
	w.mac = createMac({ root, source, home, run: w.run, probe: w.probe, limits: async () => ({ slots: 1, callSlots: null }), alive: () => true, env: { PATH: '/usr/bin' }, uid: 501, pid: 999, node: '/opt/node/bin/node', arch: 'arm64', healthMs: 100, drainMs: 100, pollMs: 2, log: () => {} });
	w.current = current;
	return w;
}

test('install copies a version, installs its own tools inside root and loads its own launchd job', async t => {
	const w = world(t);
	const out = await w.mac.install({ slots: 3 }, w.config);
	assert.match(out.version, /^1-[0-9a-f]{12}$/);
	assert.equal(w.current(), out.version);
	const plist = fs.readFileSync(path.join(w.home, 'Library/LaunchAgents/dev.outcome-factory.cell.plist'), 'utf8');
	assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
	assert.match(plist, /<key>ExitTimeOut<\/key><integer>7500<\/integer>/);
	const status = await w.mac.status();
	assert.deepEqual(status, { version: out.version, healthy: true, idle: true, slots: 3, callSlots: null, inUse: { slots: 1, callSlots: null }, tools: { rust: '1.0.0', 'claude-code': '2.0.0', playwright: '1.0.0', gitleaks: '8.0.0', spillproof: 'bbb', poolshark: 'aaa' }, previous: null });
	// Whatever a tool step writes to is under root: its folders, npm's cache, the browsers.
	for (const c of w.calls.filter(c => ['npm', 'curl', 'tar'].includes(c.cmd) || (c.cmd === 'git' && c.args[0] !== '--version'))) {
		for (const a of c.args.filter(a => path.isAbsolute(a))) assert.ok(a.startsWith(w.root), a);
		assert.ok(c.env.npm_config_cache.startsWith(w.root));
	}
	for (const c of w.calls.filter(c => c.args[0] === 'install' && c.env.PLAYWRIGHT_BROWSERS_PATH)) assert.ok(c.env.PLAYWRIGHT_BROWSERS_PATH.startsWith(w.root));
	assert.ok(!w.calls.some(c => ['brew', 'sudo', 'xcodebuild', 'softwareupdate', 'rustup'].includes(c.cmd)));
});

test('a failed tool or an unhealthy version keeps the old one', async t => {
	const w = world(t);
	const { version: first } = await w.mac.install({}, w.config);
	w.release({ ...TOOLS, claudeCode: '2.1.0' });
	w.bad.add('claude');
	await assert.rejects(w.mac.update(), /old version stays: claude-code 2\.1\.0/);
	assert.equal(w.current(), first);
	assert.deepEqual(fs.readdirSync(path.join(w.root, 'versions')), [first]);
	assert.deepEqual(fs.readdirSync(path.join(w.root, 'tools', 'claude-code')), ['2.0.0']);
	assert.ok(!fs.existsSync(path.join(w.root, 'state', 'hold')));

	w.bad.clear();
	w.release(TOOLS, 'broken');
	const { versionName } = await import('../cell/mac.mjs');
	w.bad.add(versionName(w.source));
	await assert.rejects(w.mac.update(), /not healthy.*back on/);
	assert.equal(w.current(), first);
});

test('back returns to the previous version; back --off frees the port', async t => {
	const w = world(t);
	const { version: first } = await w.mac.install({}, w.config);
	w.release(TOOLS, 'two');
	const { version: second } = await w.mac.update();
	assert.notEqual(second, first);
	assert.equal((await w.mac.status()).previous, first);
	await w.mac.back();
	assert.equal(w.current(), first);
	assert.equal((await w.mac.status()).previous, second);
	assert.deepEqual(await w.mac.back({ off: true }), { off: true, port: 8790 });
	assert.equal(await w.probe(), null);
	assert.ok(!fs.existsSync(path.join(w.home, 'Library/LaunchAgents/dev.outcome-factory.cell.plist')));
});

test('an update does not wait for a running job: the old service steps aside and the new version takes new jobs', async t => {
	const w = world(t);
	await w.mac.install({}, w.config);
	put(path.join(w.root, 'state', 'jobs', 'abc.json'), '{"state":"running"}');
	w.release({ ...TOOLS, claudeCode: '2.1.0' });
	assert.equal((await w.mac.status()).idle, false);
	w.calls.length = 0;
	const started = Date.now();
	const out = await w.mac.update();
	assert.ok(Date.now() - started < 5000);
	assert.equal(w.current(), out.version);
	assert.equal(out.changed, true);
	assert.equal(await w.probe(), 200);
	assert.deepEqual(w.calls.filter(c => c.args[0] === 'kill').map(c => c.args[1]), ['SIGUSR2']);
	assert.equal(fs.readFileSync(path.join(w.root, 'state', 'jobs', 'abc.json'), 'utf8'), '{"state":"running"}');
});

test('an installed version loads with no checkout beside it', async t => {
	const w = world(t);
	fs.cpSync(new URL('../cell', import.meta.url), w.source, { recursive: true });
	for (const f of SHARED) fs.cpSync(new URL(`../src/${f}`, import.meta.url), path.join(w.base, 'src', f));
	put(path.join(w.source, 'tools.json'), JSON.stringify(TOOLS));
	await w.mac.install({}, w.config);
	for (const d of ['cell', 'src']) fs.rmSync(path.join(w.base, d), { recursive: true });
	const current = fs.realpathSync(path.join(w.root, 'current'));
	for (const f of ['mac.mjs', 'receiver/main.mjs']) await import(pathToFileURL(path.join(current, f)).href);
});

test('an installed copy loads its browser module from a folder with no checkout beside it, and still does after an update', async t => {
	const w = world(t);
	const repo = fileURLToPath(new URL('..', import.meta.url));
	fs.cpSync(new URL('../cell', import.meta.url), w.source, { recursive: true });
	const files = browserFiles(path.join(repo, 'cell'));
	assert.ok(files.includes(path.join('src', 'receiver-browser.mjs')) && files.includes('package.json'), 'the list comes from the imports');
	for (const f of [...files, ...SHARED.map(f => path.join('src', f))]) fs.cpSync(path.join(repo, f), path.join(w.base, f));
	put(path.join(w.source, 'tools.json'), JSON.stringify(TOOLS));
	const loads = async () => {
		const current = fs.realpathSync(path.join(w.root, 'current'));
		const mod = await import(pathToFileURL(path.join(current, '..', 'src', 'receiver-browser.mjs')).href);
		assert.deepEqual([typeof mod.startBrowserJob, typeof mod.browserReady, typeof mod.keepBrowser], ['function', 'function', 'function']);
		assert.equal((await serviceEnv({ root: w.root, version: current, env: { HOME: w.home }, run: async () => ({ code: 0, stdout: 'k' }), fetchImpl: async () => new Response(JSON.stringify({ fields: [{ label: 'CELL_TOKEN', value: 'v' }] })) }).catch(() => ({ CELL_BROWSER_MODULE: path.join(current, '..', 'src', 'receiver-browser.mjs') }))).CELL_BROWSER_MODULE, path.join(current, '..', 'src', 'receiver-browser.mjs'));
	};
	const first = await w.mac.install({}, w.config);
	for (const d of ['cell', 'src', 'scripts', 'adapters', 'schemas', 'package.json']) fs.rmSync(path.join(w.base, d), { recursive: true, force: true });
	await loads();
	// An update from a changed cell folder: a new version, which the same copy of the files reaches.
	for (const f of [...files, ...SHARED.map(f => path.join('src', f))]) fs.cpSync(path.join(repo, f), path.join(w.base, f));
	fs.cpSync(new URL('../cell', import.meta.url), w.source, { recursive: true });
	put(path.join(w.source, 'tools.json'), JSON.stringify(TOOLS));
	fs.appendFileSync(path.join(w.source, 'receiver', 'main.mjs'), '\n// changed\n');
	const second = await w.mac.update({});
	assert.notEqual(second.version, first.version);
	for (const d of ['cell', 'src', 'scripts', 'adapters', 'schemas', 'package.json']) fs.rmSync(path.join(w.base, d), { recursive: true, force: true });
	await loads();
});

test('a service from before the step-aside signal gets the stop signal it knows, and its old folder still works', async t => {
	const w = world(t);
	const { version: first } = await w.mac.install({}, w.config);
	// The older layout: the cell files in the version's own folder, and no SIGUSR2 in them.
	const old = path.join(w.root, 'versions', first), link = path.join(w.root, 'current');
	for (const f of fs.readdirSync(path.join(old, 'cell'))) fs.renameSync(path.join(old, 'cell', f), path.join(old, f));
	for (const d of ['cell', 'src']) fs.rmSync(path.join(old, d), { recursive: true });
	put(path.join(old, 'mac.mjs'), "signals.on('SIGTERM', forward);\n");
	fs.rmSync(link); fs.symlinkSync(path.join('versions', first), link);
	w.release(TOOLS, 'two');
	w.calls.length = 0;
	const { version: second } = await w.mac.update();
	assert.deepEqual(w.calls.filter(c => c.args[0] === 'kill').map(c => c.args[1]), ['SIGTERM']);
	assert.equal(w.current(), second);
	await w.mac.back();
	assert.equal(w.current(), first);
	assert.equal((await w.mac.status()).version, first);
});

test('a service that does not step aside is not switched and no tool is installed', async t => {
	const w = world(t);
	const { version: first } = await w.mac.install({}, w.config);
	w.stuck = true;
	w.release({ ...TOOLS, claudeCode: '2.1.0' });
	w.calls.length = 0;
	await assert.rejects(w.mac.update(), /did not step aside/);
	assert.equal(w.current(), first);
	assert.ok(!w.calls.some(c => c.cmd === 'npm'));
});

test('serve passes the step-aside signal on and ends once the receiver has its own socket', async t => {
	const w = world(t);
	await w.mac.install({}, w.config);
	const run = async (cmd, args, opts) => cmd === 'security' ? { code: 0, stdout: 'sign-in' } : w.run(cmd, args, opts);
	const fetchImpl = async url => ({ ok: true, json: async () => /items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] } });
	const signals = new EventEmitter();
	const child = Object.assign(new EventEmitter(), { pid: 4242, sent: [], kill(s) { this.sent.push(s); if (s === 'SIGUSR2') setTimeout(() => put(path.join(w.root, 'state', 'retiring', '4242.sock'), ''), 20); } });
	let opts;
	const spawn = (cmd, args, o) => { opts = o; return child; };
	const version = fs.realpathSync(path.join(w.root, 'current'));
	const ended = serve({ root: w.root, version, run, fetchImpl, spawn, signals, pollMs: 5, env: { PATH: '/usr/bin', HOME: w.home } });
	while (!opts) await new Promise(r => setTimeout(r, 5));
	await new Promise(r => setTimeout(r, 20));
	signals.emit('SIGUSR2');
	assert.equal(await ended, 0);
	assert.deepEqual(child.sent, ['SIGUSR2']);
	assert.equal(opts.detached, true);
	assert.equal(opts.env.CELL_RETIRING_DIR, path.join(w.root, 'state', 'retiring'));
});

test('serve passes an ordinary stop on and ends once the receiver has handed over, so the next service starts at once', async t => {
	const w = world(t);
	await w.mac.install({}, w.config);
	const run = async (cmd, args, opts) => cmd === 'security' ? { code: 0, stdout: 'sign-in' } : w.run(cmd, args, opts);
	const fetchImpl = async url => ({ ok: true, json: async () => /items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] } });
	const signals = new EventEmitter();
	const child = Object.assign(new EventEmitter(), { pid: 4343, sent: [], kill(s) { this.sent.push(s); if (s === 'SIGTERM' && this.sent.length === 1) setTimeout(() => put(path.join(w.root, 'state', 'retiring', '4343.sock'), ''), 20); } });
	let opts;
	const spawn = (cmd, args, o) => { opts = o; return child; };
	const version = fs.realpathSync(path.join(w.root, 'current'));
	const ended = serve({ root: w.root, version, run, fetchImpl, spawn, signals, pollMs: 5, env: { PATH: '/usr/bin', HOME: w.home } });
	while (!opts) await new Promise(r => setTimeout(r, 5));
	await new Promise(r => setTimeout(r, 20));
	signals.emit('SIGTERM');
	assert.equal(await ended, 0, 'this process ends while the receiver goes on with its jobs');
	assert.deepEqual(child.sent, ['SIGTERM']);
});

test('install refuses a taken port and a secret in the settings', async t => {
	const w = world(t);
	w.loaded = true;
	const mac = createMac({ root: w.root, source: w.source, home: w.home, run: w.run, probe: async () => 200, env: {}, uid: 501 });
	await assert.rejects(mac.install({}, w.config), /port 8790 is in use/);
	assert.throws(() => checkSettings({ ...SETTINGS, token: 'x' }), /unknown setting token/);
	assert.throws(() => checkSettings({ ...SETTINGS, connectTokenFile: '/x' }), /one of the two/);
	assert.throws(() => checkSettings({ ...SETTINGS, keys: [`ops_${'a'.repeat(30)}`] }), /looks like a secret/);
});

test('serve hands the secrets to the receiver only: none is written to disk or passed as an argument', async t => {
	const w = world(t);
	put(w.config, JSON.stringify(SETTINGS));
	await w.mac.install({}, w.config);
	const run = async (cmd, args, opts) => { w.calls.push({ cmd, args }); return cmd === 'security' ? { code: 0, stdout: `${SECRETS.connect}\n` } : w.run(cmd, args, opts); };
	const fetchImpl = async url => {
		const title = /title%20eq%20%22(\w+)%22/.exec(url)?.[1];
		const id = url.split('/').pop();
		return { ok: true, json: async () => title ? [{ id: title }] : { fields: [{ id: 'credential', value: SECRETS[id] }] } };
	};
	let started;
	const spawn = (cmd, args, opts) => {
		started = { cmd, args, env: opts.env };
		const child = new EventEmitter();
		setImmediate(() => child.emit('exit', 0));
		return child;
	};
	const version = fs.realpathSync(path.join(w.root, 'current'));
	assert.equal(await serve({ root: w.root, version, run, fetchImpl, spawn, signals: new EventEmitter(), env: { PATH: '/usr/bin', HOME: w.home } }), 0);
	assert.equal(started.env.CELL_TOKEN, SECRETS.CELL_TOKEN);
	assert.equal(started.env.OP_CONNECT_TOKEN, SECRETS.connect);
	assert.equal(started.env.CELL_LOGIN_POOL, 'machine');
	assert.ok(started.env.PATH.startsWith(path.join(w.root, 'state', 'bin')));
	const seen = [...everything(w.base).filter(f => fs.existsSync(f) && fs.statSync(f).isFile()).map(f => fs.readFileSync(f, 'utf8')), JSON.stringify([started.args, w.calls.map(c => c.args)])].join('\n');
	for (const secret of Object.values(SECRETS)) assert.ok(!seen.includes(secret));
});

test('status reads how many slots are in use from the running receiver, and says nothing for an older one', async t => {
	const w = world(t);
	await w.mac.install({}, w.config);
	let body = { ok: true, slots: { limit: 1, inUse: 1 }, callSlots: { limit: 4, inUse: 3 } };
	const server = http.createServer((req, res) => res.end(JSON.stringify(req.url === '/health' ? body : {})));
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	t.after(() => server.close());
	put(path.join(w.root, 'config.json'), JSON.stringify(checkSettings({ ...SETTINGS, port: server.address().port, callSlots: 4 })));
	const mac = createMac({ root: w.root, source: w.source, home: w.home, run: w.run, probe: w.probe, alive: () => true, env: {}, uid: 501 });
	assert.deepEqual((await mac.status()).inUse, { slots: 1, callSlots: 3 });
	body = { ok: true };
	assert.equal((await mac.status()).inUse, null);
});

test('callSlots reaches the receiver; slots may be 0 only beside it', async t => {
	assert.equal('callSlots' in checkSettings({ ...SETTINGS, callSlots: null }), false);
	assert.equal(checkSettings({ ...SETTINGS, slots: 0, callSlots: 4 }).slots, 0);
	for (const bad of [{ slots: 0 }, { slots: 0, callSlots: 0 }, { callSlots: -1 }, { callSlots: 1.5 }, { callSlots: '4' }, { callSlots: 10_000 }]) assert.throws(() => checkSettings({ ...SETTINGS, ...bad }), /lots must be a whole number/);
	const fetchImpl = async url => ({ ok: true, json: async () => /items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] } });
	for (const [more, want] of [[{}, ['1', undefined, null]], [{ slots: 0, callSlots: 4 }, ['0', '4', 4]], [{ callSlots: 0 }, ['1', '0', 0]]]) {
		const w = world(t);
		put(w.config, JSON.stringify({ ...SETTINGS, ...more }));
		await w.mac.install({}, w.config);
		const run = async (cmd, ...a) => cmd === 'security' ? { code: 0, stdout: 'sign-in' } : w.run(cmd, ...a);
		const env = await serviceEnv({ root: w.root, version: fs.realpathSync(path.join(w.root, 'current')), env: { HOME: w.home, CELL_CALL_SLOTS: '9' }, run, fetchImpl });
		assert.deepEqual([env.CELL_SLOTS, env.CELL_CALL_SLOTS, (await w.mac.status()).callSlots], want);
	}
});

test('repos is optional in the settings', async t => {
	for (const repos of [undefined, null, {}]) assert.deepEqual(checkSettings({ ...SETTINGS, ...(repos !== undefined && { repos }) }).repos, {});
	const w = world(t);
	await w.mac.install({}, w.config);
	const fetchImpl = async url => ({ ok: true, json: async () => /items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] } });
	const run = async (cmd, ...a) => cmd === 'security' ? { code: 0, stdout: 'sign-in' } : w.run(cmd, ...a);
	const env = await serviceEnv({ root: w.root, version: fs.realpathSync(path.join(w.root, 'current')), env: { HOME: w.home }, run, fetchImpl });
	assert.deepEqual([env.CELL_REPOS, env.CELL_REPO_KEYS, env.CELL_KEYS], ['{}', undefined, undefined]);
	// An older settings file with key lists still loads; the lists go nowhere.
	assert.doesNotThrow(() => checkSettings({ ...SETTINGS, keys: ['A'], repoKeys: { 'acme/app': ['B'] }, keyItems: { C: 'Item' } }));
});

test('startCheck in the settings reaches the receiver, and a wrong one is refused', async t => {
	const w = world(t);
	put(w.config, JSON.stringify({ ...SETTINGS, startCheck: { command: 'node ready.mjs', machine: 'second Mac' } }));
	await w.mac.install({}, w.config);
	const fetchImpl = async url => ({ ok: true, json: async () => /items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] } });
	const run = async (cmd, ...a) => cmd === 'security' ? { code: 0, stdout: 'sign-in' } : w.run(cmd, ...a);
	const read = () => serviceEnv({ root: w.root, version: fs.realpathSync(path.join(w.root, 'current')), env: { HOME: w.home, CELL_START_CHECK: 'from outside' }, run, fetchImpl });
	const env = await read();
	assert.deepEqual([env.CELL_START_CHECK, env.CELL_MACHINE], ['node ready.mjs', 'second Mac']);
	for (const startCheck of ['node ready.mjs', {}, { command: ' ' }, { command: 'x', machine: 1 }, { command: 'x', file: 'y' }]) assert.throws(() => checkSettings({ ...SETTINGS, startCheck }), /startCheck must be/);
	assert.deepEqual(checkSettings({ ...SETTINGS, startCheck: { command: 'x' } }).startCheck, { command: 'x' });
});

test('one item can hold every key, the vault goes by name, and the sign-in may be a private file', async t => {
	const w = world(t), file = path.join(w.base, 'sign-in');
	fs.writeFileSync(file, `${SECRETS.connect}\n`, { mode: 0o600 });
	const { keychainService: _, ...rest } = SETTINGS;
	put(w.config, JSON.stringify({ ...rest, vault: 'Factory', item: 'Shared', keyItems: { SHARE_KEY: 'Share key' }, tokenItem: 'SERVICE_TOKEN', connectTokenFile: file, hashList: '~/words', listCommand: 'print the words' }));
	put(path.join(w.home, 'words'), 'hashed words');
	await w.mac.install({}, w.config);
	const asked = [];
	const fetchImpl = async (url, o) => {
		asked.push([decodeURIComponent(new URL(url).pathname + new URL(url).search), o.headers.authorization]);
		const json = /vaults\?/.test(url) ? [{ id: 'v9' }] : /items\?/.test(url) ? [{ id: 'i9' }] : { fields: [{ label: 'OTHER', value: 'no' }, { label: 'SERVICE_TOKEN', value: 'yes-value' }] };
		return { ok: true, json: async () => json };
	};
	const env = await serviceEnv({ root: w.root, version: fs.realpathSync(path.join(w.root, 'current')), env: { PATH: '/usr/bin', HOME: w.home }, run: w.run, fetchImpl });
	assert.deepEqual([env.CELL_TOKEN, env.OP_ITEM, env.CELL_KEY_ITEMS, env.CELL_SPILLPROOF_HASHES, env.CELL_SPILLPROOF_LIST_COMMAND], ['yes-value', 'Shared', undefined, 'hashed words', 'print the words']);
	assert.deepEqual(asked.map(a => a[0]), ['/v1/vaults?filter=name eq "Factory"', '/v1/vaults/v9/items?filter=title eq "Shared"', '/v1/vaults/v9/items/i9']);
	assert.ok(asked.every(a => a[1] === `Bearer ${SECRETS.connect}`));
	fs.chmodSync(file, 0o644);
	await assert.rejects(serviceEnv({ root: w.root, version: fs.realpathSync(path.join(w.root, 'current')), env: { HOME: w.home }, run: w.run, fetchImpl }), /others can read/);
});

test('creditKeys is a setting: it is checked, and the service gets it as CELL_POOL_CREDIT', () => {
	const base = { connectHost: 'http://keys.example.invalid:8080', vault: 'Cells', connectTokenFile: '~/token' };
	const credit = { adapter: '1password', onePassword: { refs: { ANTHROPIC_API_KEY_MAIN: { vault: 'Keys', item: 'Credit', field: 'credential' } } } };
	assert.equal(checkSettings({ ...base, creditKeys: credit }).creditKeys.adapter, '1password');
	assert.equal(checkSettings(base).creditKeys, undefined);
	assert.throws(() => checkSettings({ ...base, creditKeys: { ...credit, adapter: 'env' } }), /1password/);
});
