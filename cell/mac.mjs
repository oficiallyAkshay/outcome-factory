#!/usr/bin/env node
// The job receiver on a Mac, without Docker:
//   node cell/mac.mjs install|status|back|uninstall|update --root <folder> [--slots n] [--port p] [--host <address>] [--config <file>]
// <root>/versions/<VERSION>-<hash> holds copies of cell/, <root>/current names the one in use, and a launchd job runs
// `current/mac.mjs serve`, which reads the secrets and starts receiver/main.mjs. A change of version happens only with the
// old service stepped aside: it frees the port and finishes its own jobs, and a hold file keeps the new one down until the version is in place. No secret is written to disk.
//   settings: repos slots callSlots port host label connectHost vault item keychainService connectTokenFile tokenItem ghTokenItem toolRepos sheet hashList listCommand ghReadApps startCheck configRepos creditKeys
//   creditKeys: where the job service's Pool Shark reads credit keys: references and names only (receiver/pool-credit.mjs); none: no credit lane
//   configRepos: the configuration repositories, a list as receiver/config-repos.mjs parseList takes it; their copies are in ~/.outcome-factory/pins.
//   keys, repoKeys and keyItems of an older settings file are ignored: every job gets every key of the vault (receiver/keys.mjs).
//   callSlots: how many jobs with no repository run at once, apart from slots (then slots may be 0); without it they share slots.
//   repos is optional: with none, a job gives the address of its repository. toolRepos is for the install of the tools only.
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksLikeCredential } from '../src/credential-shapes.mjs';
import { parseList } from './receiver/config-repos.mjs';
import { creditSettings } from './receiver/pool-credit.mjs';
import { connectKeys } from './receiver/keys.mjs';
import { exec, stateFolder, writeState, REMOTE_MAX_TIMEOUT_MINUTES } from './receiver/lib.mjs';
import { ensureTools, followsReleases, installed, machineReport, ownTools, toolPaths } from './receiver/mac-tools.mjs';
import { ensureRelease, readPointer, shimText } from './receiver/mac-swap.mjs';

export const LABEL = 'dev.outcome-factory.cell';
// Longer than the longest job, so a stop drains.
export const STOP_S = (REMOTE_MAX_TIMEOUT_MINUTES + 5) * 60;
const SETTINGS = ['repos', 'keys', 'repoKeys', 'keyItems', 'slots', 'callSlots', 'port', 'host', 'label', 'connectHost', 'vault', 'item', 'keychainService', 'connectTokenFile', 'tokenItem', 'ghTokenItem', 'toolRepos', 'sheet', 'engine', 'boardDir', 'hashList', 'listCommand', 'ghReadApps', 'startCheck', 'browser', 'configRepos', 'creditKeys'];
const SOURCE = path.dirname(fileURLToPath(import.meta.url));

export function checkSettings(config) {
	const unknown = Object.keys(config).filter(k => !SETTINGS.includes(k));
	if (unknown.length) throw new Error(`unknown setting ${unknown.join(', ')}: the file holds no secret, only ${SETTINGS.join(', ')}`);
	if (looksLikeCredential(JSON.stringify(config))) throw new Error('the settings hold what looks like a secret: keep it in the key store');
	const out = { slots: 1, port: 8790, host: '127.0.0.1', label: LABEL, tokenItem: 'CELL_TOKEN', repos: {}, ...config };
	out.repos ??= {};
	if (out.callSlots === null) delete out.callSlots;
	if (out.callSlots !== undefined && !(Number.isInteger(out.callSlots) && out.callSlots >= 0 && out.callSlots <= 9999)) throw new Error('callSlots must be a whole number from 0 to 9999');
	for (const k of ['slots', 'port']) if (!Number.isInteger(out[k]) || out[k] < (k === 'slots' && out.callSlots > 0 ? 0 : 1)) throw new Error(`${k} must be a whole number of 1 or more${k === 'slots' ? ', or 0 with callSlots above 0' : ''}`);
	for (const k of ['connectHost', 'vault']) if (!out[k]) throw new Error(`the settings name no ${k}`);
	// The key store's sign-in: an item of the login Keychain, or a file only this user reads that is already on the Mac.
	if (!out.keychainService === !out.connectTokenFile) throw new Error('the settings name keychainService or connectTokenFile, one of the two');
	const check = out.startCheck;
	if (check !== undefined && !(typeof check?.command === 'string' && check.command.trim() && (check.machine === undefined || (typeof check.machine === 'string' && check.machine.trim())) && Object.keys(check).every(k => ['command', 'machine'].includes(k)))) throw new Error('startCheck must be { "command": "..." }, with an optional "machine" name');
	// An array only: serviceEnv would make a string of JSON a quoted string, which the receiver cannot read.
	if (out.configRepos !== undefined && !Array.isArray(out.configRepos)) throw new Error('configRepos must be a list');
	if (out.configRepos !== undefined) parseList(out.configRepos);
	if (out.creditKeys !== undefined) creditSettings(out.creditKeys, { OP_CONNECT_HOST: out.connectHost });
	if (!/^[A-Za-z0-9.-]+$/.test(out.label)) throw new Error('label must be a launchd label');
	return out;
}

function files(dir, rel = '') {
	return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).filter(e => e.name !== '.DS_Store')
		.flatMap(e => e.isDirectory() ? files(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]).sort();
}
// The files of ../src that the receiver imports: a version holds its own copy, so it starts with no checkout beside it.
export const SHARED = ['act-words.mjs', 'credential-shapes.mjs', 'start-check.mjs'];
// The files the browser module (src/receiver-browser.mjs) needs, read from what it imports, so a new import cannot be missed: each file of
// its imports, as a path from the repository folder, then package.json and the schemas (a folder the code reads whole). Nothing when the
// module is not beside the cell.
const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
export function browserFiles(source) {
	const repo = path.join(source, '..');
	const entry = path.join(repo, BROWSER_MODULE);
	if (!fs.existsSync(entry)) return [];
	const seen = new Set();
	const walk = file => {
		if (seen.has(file) || !fs.existsSync(file)) return;
		seen.add(file);
		if (file.endsWith('.mjs')) for (const m of fs.readFileSync(file, 'utf8').matchAll(IMPORT)) walk(path.resolve(path.dirname(file), m[1]));
	};
	walk(entry);
	const schemas = fs.existsSync(path.join(repo, 'schemas')) ? files(path.join(repo, 'schemas')).map(f => path.join(repo, 'schemas', f)) : [];
	return [...seen, ...schemas, path.join(repo, 'package.json')].map(f => path.relative(repo, f));
}
export const BROWSER_MODULE = path.join('src', 'receiver-browser.mjs');
const sharedList = source => [...new Set([...SHARED.map(f => path.join('src', f)), ...browserFiles(source)])].sort();
const sharedFile = (source, rel) => path.join(source, '..', rel);
export function versionName(source) {
	const h = createHash('sha256');
	for (const f of sharedList(source)) h.update(`${f}\0`).update(fs.readFileSync(sharedFile(source, f))).update('\0');
	for (const f of files(source)) h.update(`${f}\0`).update(fs.readFileSync(path.join(source, f))).update('\0');
	return `${fs.readFileSync(path.join(source, 'VERSION'), 'utf8').trim()}-${h.digest('hex').slice(0, 12)}`;
}

// A version is versions/<name>/{cell,src}; one installed before 5.5.1 has the cell files in versions/<name> itself.
const cellIn = dir => fs.existsSync(path.join(dir, 'cell')) ? path.join(dir, 'cell') : dir;
const nameOf = dir => path.basename(path.basename(dir) === 'cell' ? path.dirname(dir) : dir);

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const httpProbe = async url => { try { return (await fetch(url, { signal: AbortSignal.timeout(20_000) })).status; } catch { return null; } };
// Both limits of the running receiver and how many are in use; nothing when it does not answer or is an older one.
const httpLimits = async url => {
	try { const { slots, callSlots } = await (await fetch(url, { signal: AbortSignal.timeout(20_000) })).json(); return slots ? { slots: slots.inUse, callSlots: callSlots?.inUse ?? null } : null; } catch { return null; }
};
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function paths(root) {
	const state = path.join(root, 'state');
	return {
		root, state, versions: path.join(root, 'versions'), current: path.join(root, 'current'), config: path.join(root, 'config.json'),
		previous: path.join(state, 'previous'), running: path.join(state, 'running.json'), hold: path.join(state, 'hold'),
		jobs: path.join(state, 'jobs'), log: path.join(state, 'service.log'), bin: path.join(state, 'bin'), scratch: path.join(root, 'scratch'),
	};
}

export function plist({ label, node, root, searchPath, home }) {
	const p = paths(root);
	const args = [node, path.join(p.current, 'mac.mjs'), 'serve', '--root', root].map(a => `<string>${xml(a)}</string>`).join('');
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ExitTimeOut</key><integer>${STOP_S}</integer>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(searchPath)}</string><key>HOME</key><string>${xml(home)}</string></dict>
<key>StandardOutPath</key><string>${xml(p.log)}</string>
<key>StandardErrorPath</key><string>${xml(p.log)}</string>
</dict></plist>
`;
}

export function createMac({
	root, source = SOURCE, run = exec, probe = httpProbe, limits = httpLimits, alive = isAlive, env = process.env, home = os.homedir(), uid = os.userInfo().uid,
	node = process.execPath, arch = process.arch === 'x64' ? 'x64' : 'arm64', pid = process.pid,
	healthMs = 60_000, drainMs = STOP_S * 1000, pollMs = 500, log = text => process.stderr.write(`[cell-mac] ${text}\n`),
}) {
	root = path.resolve(root);
	const p = paths(root);
	const sleep = () => new Promise(r => setTimeout(r, pollMs));
	const until = async (ms, test) => {
		for (const end = Date.now() + ms; ;) {
			if (await test()) return true;
			if (Date.now() >= end) return false;
			await sleep();
		}
	};
	const settings = () => { const c = readJson(p.config); if (!c) throw new Error(`nothing is installed in ${root}`); return c; };
	const current = () => { try { return nameOf(fs.readlinkSync(p.current)); } catch { return null; } };
	const previous = () => { try { return fs.readFileSync(p.previous, 'utf8').trim() || null; } catch { return null; } };
	const listOf = name => JSON.parse(fs.readFileSync(path.join(cellIn(path.join(p.versions, name)), 'tools.json'), 'utf8'));
	const flip = name => {
		const tmp = `${p.current}.${pid}.tmp`;
		fs.rmSync(tmp, { force: true });
		fs.symlinkSync(path.relative(root, cellIn(path.join(p.versions, name))), tmp);
		fs.renameSync(tmp, p.current);
	};
	const url = c => `http://${c.host === '0.0.0.0' ? '127.0.0.1' : c.host === '::' ? '[::1]' : c.host.includes(':') ? `[${c.host}]` : c.host}:${c.port}/health`;
	const plistFile = c => path.join(home, 'Library', 'LaunchAgents', `${c.label}.plist`);
	const target = c => `gui/${uid}/${c.label}`;
	const stepsAside = () => { try { return fs.readFileSync(path.join(cellIn(path.join(p.versions, serving().version)), 'mac.mjs'), 'utf8').includes("signals.on('SIGUSR2'"); } catch { return false; } };
	const serving = () => { const r = readJson(p.running); return r && alive(r.pid) ? r : null; };
	const idle = () => {
		if (!serving() || serving().drained) return true;
		let names = [];
		try { names = fs.readdirSync(p.jobs).filter(n => n.endsWith('.json')); } catch { return true; }
		return names.every(n => readJson(path.join(p.jobs, n))?.state === 'done');
	};
	const launch = async (...args) => {
		const r = await run('launchctl', args, { env, timeoutMs: (STOP_S + 60) * 1000 });
		if (r.code !== 0) throw new Error(`launchctl ${args[0]} failed (exit ${r.code})`);
	};
	const loaded = async c => (await run('launchctl', ['print', target(c)], { env, timeoutMs: 15_000 })).code === 0;

	function stage() {
		const name = versionName(source);
		const dir = path.join(p.versions, name);
		if (fs.existsSync(dir)) return { name, fresh: false };
		const tmp = `${dir}.${pid}.tmp`;
		fs.rmSync(tmp, { recursive: true, force: true });
		fs.cpSync(source, path.join(tmp, 'cell'), { recursive: true, filter: f => path.basename(f) !== '.DS_Store' });
		for (const f of sharedList(source)) fs.cpSync(sharedFile(source, f), path.join(tmp, f));
		fs.renameSync(tmp, dir);
		return { name, fresh: true };
	}

	// Makes the service step aside: it frees the port and finishes its running jobs on its own, so the update never waits for them.
	// The new service stays down until the hold is gone.
	async function withDrained(c, work) {
		stateFolder(p.state);
		const held = Number(readJson(p.hold));
		if (held && held !== pid && alive(held)) throw new Error('another change is under way');
		writeState(p.hold, `${pid}\n`);
		try {
			if (serving() && !serving().drained) {
				// SIGUSR2 kills a service that has no handler for it, jobs and all: an older one stops taking jobs on SIGTERM and ends after the last.
				const aside = stepsAside();
				if (!idle()) log(aside ? 'jobs are running: they finish on the old version while the new one takes new jobs' : 'jobs are running: waiting for them to end');
				await launch('kill', aside ? 'SIGUSR2' : 'SIGTERM', target(c));
				if (!await until(drainMs, () => !serving() || serving().drained)) throw new Error('the service did not step aside: nothing was changed');
			}
			return await work();
		} finally { fs.rmSync(p.hold, { force: true }); }
	}

	const healthy = (c, name) => until(healthMs, async () => {
		const r = serving();
		return r?.version === name && !r.drained && await probe(url(c)) === 200;
	});

	async function start(c) {
		if (await loaded(c)) return;
		const file = plistFile(c);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const searchPath = [...new Set([path.dirname(node), ...String(env.PATH ?? '').split(':'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].filter(Boolean).join(':');
		fs.writeFileSync(file, plist({ label: c.label, node, root, searchPath, home }));
		await launch('bootstrap', `gui/${uid}`, file);
	}

	async function stop(c) {
		if (await loaded(c)) await run('launchctl', ['bootout', target(c)], { env, timeoutMs: (STOP_S + 60) * 1000 });
		if (!await until(drainMs, async () => !await loaded(c))) throw new Error('the service did not stop');
		fs.rmSync(plistFile(c), { force: true });
	}

	// Puts `name` in use. Tools first, with the service drained; an unhealthy start goes back to the last good version by itself.
	async function change(c, name, { fresh = false } = {}) {
		const from = current();
		const list = listOf(name);
		const complete = ownTools(list).every(t => installed(root, t));
		if (from === name && complete && serving() && await probe(url(c)) === 200) return { version: name, changed: false };
		try {
			await withDrained(c, async () => {
				const failed = await ensureTools({ root, list, run, env, node, arch, toolRepos: c.toolRepos });
				if (followsReleases(list, 'poolshark')) {
					// The release in use stays when it passes; else the newest release of the major is installed and checked first.
					if (!c.toolRepos?.poolshark) failed.push('poolshark: the settings name no toolRepos.poolshark');
					else await ensureRelease({ stateDir: p.state, repo: c.toolRepos.poolshark, major: list.macPoolshark.major, min: list.macPoolshark.min, env, run }).catch(e => failed.push(`poolshark: ${e.message}`));
				}
				if (failed.length) throw new Error(`the update failed and the old version stays: ${failed.join('; ')}`);
				flip(name);
			});
		} catch (e) {
			if (fresh && current() !== name) fs.rmSync(path.join(p.versions, name), { recursive: true, force: true });
			throw e;
		}
		await start(c);
		if (await healthy(c, name)) {
			if (from && from !== name) writeState(p.previous, `${from}\n`);
			return { version: name, changed: true };
		}
		if (from && from !== name) {
			flip(from);
			await launch('kickstart', '-k', target(c));
			throw new Error(`${name} was not healthy in ${healthMs / 1000} s: back on ${from}`);
		}
		await stop(c);
		throw new Error(`${name} was not healthy in ${healthMs / 1000} s: the service is stopped, see ${p.log}`);
	}

	const report = async name => {
		const missing = await machineReport({ list: listOf(name), run, env });
		for (const line of missing) log(line);
		return missing;
	};

	return {
		async install(flags = {}, file) {
			const before = readJson(p.config);
			const given = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : before;
			if (!given) throw new Error('install needs --config');
			const c = checkSettings({ ...given, ...flags });
			if (!(before && await loaded(before)) && await probe(url(c)) !== null) throw new Error(`port ${c.port} is in use: stop what holds it first`);
			if (before && before.label !== c.label) await stop(before);
			for (const d of [p.versions, p.state, p.scratch]) stateFolder(d);
			const { name, fresh } = stage();
			writeState(p.config, `${JSON.stringify(c, null, 2)}\n`);
			// Changed settings reach a running service only by a restart.
			const restart = before && current() === name && JSON.stringify(before) !== JSON.stringify(c);
			if (restart) await withDrained(c, async () => {});
			const out = await change(c, name, { fresh });
			return { ...out, missing: await report(name) };
		},
		async update(flags = {}, file) {
			settings();
			return this.install(flags, file);
		},
		async back({ off = false } = {}) {
			const c = settings();
			if (off) {
				await stop(c);
				if (!await until(healthMs, async () => await probe(url(c)) === null)) throw new Error(`port ${c.port} is still taken`);
				return { off: true, port: c.port };
			}
			const name = previous();
			if (!name || !fs.existsSync(path.join(p.versions, name))) throw new Error('there is no previous version');
			return change(c, name);
		},
		async status() {
			const c = settings();
			const name = current();
			const list = name ? listOf(name) : {};
			return {
				version: name, healthy: await probe(url(c)) === 200, idle: idle(), slots: c.slots, callSlots: c.callSlots ?? null, inUse: await limits(url(c)),
				tools: Object.fromEntries(ownTools(list).map(t => [t.name, installed(root, t) ? t.version : null])), previous: previous(),
			};
		},
		async uninstall() {
			const c = settings();
			await stop(c);
			for (const d of [p.current, p.versions, path.join(root, 'tools'), p.scratch, p.state, p.config]) fs.rmSync(d, { recursive: true, force: true });
			return { uninstalled: true };
		},
	};
}

const homePath = (file, env) => file.replace(/^~(?=\/)/, env.HOME ?? os.homedir());

/** The service's variables. The secrets are read here, at each start, and live only in this environment. */
export async function serviceEnv({ root, version, env = process.env, run = exec, fetchImpl = fetch, node = process.execPath }) {
	const p = paths(root);
	const c = readJson(p.config);
	let connect = '';
	if (c.connectTokenFile) {
		const file = homePath(c.connectTokenFile, env);
		if (fs.statSync(file).mode & 0o077) throw new Error('others can read connectTokenFile: set its mode to 600');
		connect = fs.readFileSync(file, 'utf8').trim();
	} else {
		const r = await run('security', ['find-generic-password', '-s', c.keychainService, '-w'], { env, timeoutMs: 15_000 });
		connect = r.code === 0 ? r.stdout.trim() : '';
	}
	if (!connect) throw new Error(`the key store's sign-in is not in ${c.connectTokenFile ? 'connectTokenFile' : `the Keychain (${c.keychainService})`}`);
	const want = [c.tokenItem, c.ghTokenItem].filter(Boolean);
	const got = await connectKeys({ host: c.connectHost, token: connect, vault: c.vault, item: c.item, fetchImpl }).load(want);
	const lost = want.filter(n => !got[n]);
	if (lost.length) throw new Error(`the key store has no ${lost.join(', ')}`);

	// The private word list, as salted hashes, for a Spillproof that takes no listCommand. With neither a push to a public repository is refused.
	const hashes = c.hashList ? fs.readFileSync(homePath(c.hashList, env), 'utf8') : '';

	const tools = toolPaths(root, JSON.parse(fs.readFileSync(path.join(version, 'tools.json'), 'utf8')));
	fs.rmSync(p.bin, { recursive: true, force: true });
	stateFolder(p.bin);
	for (const name of ['claude', 'gitleaks', 'chromium']) if (tools[name]) fs.symlinkSync(tools[name], path.join(p.bin, name));
	const q = s => `'${s.replaceAll("'", "'\\''")}'`;
	const list = JSON.parse(fs.readFileSync(path.join(version, 'tools.json'), 'utf8'));
	// A pin by major version: the shim runs the release the job service took last (poolshark-use.json), and the service rewrites it when it takes a newer one.
	const use = followsReleases(list, 'poolshark') ? readPointer(p.state) : null;
	if (use) {
		const cli = fs.realpathSync(use.command[0]);
		tools.poolshark = cli;
		fs.writeFileSync(path.join(p.bin, 'poolshark'), shimText({ version: use.version, command: [node, cli] }), { mode: 0o700 });
	} else if (tools.poolshark) fs.writeFileSync(path.join(p.bin, 'poolshark'), `#!/bin/sh\nexec ${q(node)} ${q(tools.poolshark)} "$@"\n`, { mode: 0o700 });

	const git = [['user.name', 'Outcome Factory'], ['user.email', 'noreply@outcome-factory.invalid'], ['credential.https://github.com.helper', ''], ['credential.https://github.com.helper', '!gh auth git-credential']];
	const out = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CELL_|OP_|ANTHROPIC_|CLAUDE_CODE_|GH_TOKEN$|GIT_)/.test(k)));
	return {
		...out,
		PATH: [p.bin, tools.rustBin, env.PATH ?? ''].filter(Boolean).join(':'),
		CELL_TOKEN: got[c.tokenItem], CELL_REPOS: JSON.stringify(c.repos ?? {}),
		CELL_SHEET: JSON.stringify(c.sheet ?? {}), ...(c.browser && { CELL_BROWSER: JSON.stringify(c.browser) }), CELL_BROWSER_MODULE: fileURLToPath(new URL('../src/receiver-browser.mjs', import.meta.url)), ...(env.OF_BROWSER_CDP && { OF_BROWSER_CDP: env.OF_BROWSER_CDP }), ...(env.OF_BROWSER_ERROR && { OF_BROWSER_ERROR: env.OF_BROWSER_ERROR }), ...(c.engine?.address && { CELL_ENGINE_ADDRESS: c.engine.address }), ...(c.engine?.token && { CELL_ENGINE_TOKEN: c.engine.token }), ...(c.boardDir && { CELL_BOARD_DIR: homePath(c.boardDir, env) }), CELL_SLOTS: String(c.slots), ...(c.callSlots !== undefined && { CELL_CALL_SLOTS: String(c.callSlots) }), CELL_HOST: c.host, PORT: String(c.port), CELL_SCRATCH: p.scratch, CELL_RETIRING_DIR: path.join(p.state, 'retiring'), POOLSHARK_STATE_DIR: p.state,
		OP_CONNECT_HOST: c.connectHost, OP_CONNECT_TOKEN: connect, OP_VAULT: c.vault, ...(c.item && { OP_ITEM: c.item }), DISABLE_AUTOUPDATER: '1',
		CARGO_HOME: path.join(p.scratch, 'cargo'), CARGO_TARGET_DIR: path.join(p.scratch, 'cargo-target'),
		RUSTUP_HOME: tools.rustup ?? env.RUSTUP_HOME ?? path.join(env.HOME ?? os.homedir(), '.rustup'),
		...(tools.browsers ? { PLAYWRIGHT_BROWSERS_PATH: tools.browsers } : {}),
		...(tools.poolshark ? { POOLSHARK_CLI: tools.poolshark } : {}),
		...(use ? { CELL_POOLSHARK_SHIM: path.join(p.bin, 'poolshark') } : {}),
		...(c.toolRepos?.poolshark ? { CELL_POOLSHARK_REPO: c.toolRepos.poolshark } : {}),
		...(tools.spillproof ? { SPILLPROOF_CLI: tools.spillproof, SPILLPROOF_HOME: path.join(p.state, 'spillproof') } : {}),
		...(c.ghTokenItem ? { GH_TOKEN: got[c.ghTokenItem] } : {}),
		...(hashes ? { CELL_SPILLPROOF_HASHES: hashes } : {}),
		...(c.listCommand ? { CELL_SPILLPROOF_LIST_COMMAND: c.listCommand } : {}),
		...(c.ghReadApps ? { CELL_GH_READ_APPS: JSON.stringify(c.ghReadApps) } : {}),
		...(c.startCheck ? { CELL_START_CHECK: c.startCheck.command, ...(c.startCheck.machine && { CELL_MACHINE: c.startCheck.machine }) } : {}),
		...(c.configRepos && { CELL_CONFIG_REPOS: JSON.stringify(c.configRepos) }),
		...(c.creditKeys && { CELL_POOL_CREDIT: JSON.stringify(c.creditKeys) }),
		CELL_LOGIN_POOL: 'machine', // the login is the machine's own account pool
		GIT_CONFIG_COUNT: String(git.length), ...Object.fromEntries(git.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
	};
}

/** What launchd runs. It passes the stop signal on; drained with a change under way, it stays down until the change is done. */
export async function serve({ root, version = SOURCE, spawn = nodeSpawn, signals = process, alive = isAlive, pid = process.pid, pollMs = 500, ...rest }) {
	const p = paths(path.resolve(root));
	stateFolder(p.state);
	const mark = drained => writeState(p.running, `${JSON.stringify({ pid, version: nameOf(version), drained })}\n`);
	const held = () => { const h = Number(readJson(p.hold)); return !!h && alive(h); };
	const waitOut = async () => {
		mark(true);
		let told = false;
		signals.on('SIGTERM', () => { told = true; });
		while (held() && !told) await new Promise(r => setTimeout(r, pollMs));
		return 0;
	};
	if (held()) return waitOut();
	const env = await serviceEnv({ root: p.root, version, ...rest });
	mark(false);
	// Its own process group: when this process ends at a change of version, launchd leaves the receiver to finish its jobs.
	const child = spawn(process.execPath, [path.join(version, 'receiver', 'main.mjs')], { env, stdio: 'inherit', detached: true });
	let look;
	const sock = path.join(p.state, 'retiring', `${child.pid}.sock`);
	let forward;
	const code = await new Promise(resolve => {
		// The receiver steps aside, and this process ends once its own socket shows the port is free: launchd then starts the next
		// service at once, and the jobs of this one run on.
		const wait = () => {
			clearInterval(look);
			look = setInterval(() => { if (fs.existsSync(sock)) resolve(0); }, pollMs);
			setTimeout(() => resolve(0), 10_000).unref();
		};
		// A change of version.
		const step = () => {
			child.kill('SIGUSR2');
			signals.off('SIGTERM', forward);
			signals.off('SIGINT', forward);
			wait();
		};
		// An ordinary stop: the receiver hands over at its first stop signal, and a second one stops its jobs.
		forward = () => { child.kill('SIGTERM'); wait(); };
		signals.on('SIGTERM', forward);
		signals.on('SIGINT', forward);
		signals.on('SIGUSR2', step);
		child.on('error', () => resolve(1));
		child.on('exit', c => resolve(c ?? 1));
	});
	clearInterval(look);
	signals.removeAllListeners?.('SIGUSR2');
	signals.off('SIGTERM', forward);
	signals.off('SIGINT', forward);
	return held() ? waitOut() : code;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
	const [command, ...rest] = argv;
	const opts = {};
	for (let i = 0; i < rest.length; i++) {
		const key = rest[i].replace(/^--/, '');
		if (key === 'off') opts.off = true;
		else if (['root', 'slots', 'port', 'host', 'config'].includes(key) && rest[i + 1] !== undefined) opts[key] = rest[++i];
		else throw new Error(`unknown argument ${rest[i]}`);
	}
	if (!['install', 'status', 'back', 'uninstall', 'update', 'serve'].includes(command) || !opts.root) throw new Error('usage: mac.mjs install|status|back|uninstall|update --root <folder> [--slots n] [--port p] [--host address] [--config file] [--off]');
	if (command === 'serve') return serve({ root: opts.root, ...deps });
	const flags = Object.fromEntries(['slots', 'port', 'host'].filter(k => opts[k] !== undefined).map(k => [k, k === 'host' ? opts[k] : Number(opts[k])]));
	const mac = createMac({ root: opts.root, ...deps });
	const out = command === 'install' || command === 'update' ? await mac[command](flags, opts.config) : await mac[command]({ off: opts.off });
	process.stdout.write(`${JSON.stringify(out)}\n`);
	return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { process.exit(await main()); } catch (e) { process.stderr.write(`[cell-mac] ${e.message}\n`); process.exit(1); }
}
