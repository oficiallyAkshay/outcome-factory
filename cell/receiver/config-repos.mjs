// The configuration repositories of a machine that runs jobs: the latest main of each listed repository as a real folder at <root>/<name>,
// with no git remote and read only, and a link to each listed skill in the skills folder of the job's Claude. A new commit is fetched
// beside the folder and swapped in whole. A failure is tried once more; a second one keeps the older files, and the next call starts
// from the beginning. This repository names none of them: the list is a setting of the machine (CELL_CONFIG_REPOS).
// On a Linux cell ./start.sh runs this file as root, beside the receiver: it installs at its start, then updates each time the receiver
// connects to its socket, so the copies are root's and a job can read them but not change them. A Mac's receiver updates by itself.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, validAddress } from './lib.mjs';

export const ROOT = '/home/node/.outcome-factory/pins';
export const SOCKET = '/run/of-config-repos.sock';
const SKILLS_DIR = '/home/node/.claude/skills';
const ASK_REMOTE_MS = 15_000;
const CLONE_MS = 120_000;
const CHECK_MS = 30_000;
const LOCK_MS = 10 * 60_000;
const LOCK_POLL_MS = 100;
export const ASK_MS = 60_000;
export const START_WAIT_MS = 120_000;
export const EVERY_MS = 30 * 60_000;
// A job start waits this long for the copies, from the arrival of its request with the wait for a slot counted, and a start that got its
// slot late still has UPDATE_LEAST_MS. The client gives up after 30 seconds (cell/client.mjs REQUEST_MS).
export const START_MS = 20_000;
export const UPDATE_LEAST_MS = 3000;
// Names a Mac's folder of copies already holds for other things.
const RESERVED = ['bin', 'logs', 'pins.json'];
const NEED_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const validNeed = n => typeof n === 'string' && NEED_RE.test(n);

// What every job may push to this repository (prepush.mjs): new or moved branches under a prefix, and new note files in a folder on main.
const PART = '[A-Za-z0-9_-][A-Za-z0-9._-]*';
const PREFIX_RE = new RegExp(`^(${PART}/)+$`), FOLDER_RE = new RegExp(`^${PART}(/${PART})*$`);
const validPushes = p => !!p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length > 0
	&& Object.entries(p).every(([k, v]) => ['branches', 'notes'].includes(k) && Array.isArray(v) && v.length > 0 && v.every(s => typeof s === 'string' && (k === 'branches' ? PREFIX_RE : FOLDER_RE).test(s)));
/** The entries of the list that take a push: [{ address, branches?, notes? }]. A list that cannot be read allows none. */
export function pushRules(text) {
	try { return parseList(text).filter(e => e.pushes).map(({ address, pushes }) => ({ address, ...pushes })); } catch { return []; }
}

const nameOf = address => address.split('/')[1];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const within = (promise, ms) => new Promise((resolve, reject) => {
	const timer = setTimeout(() => reject(new Error('the update did not finish in time')), ms);
	promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

/** The list, from its JSON text or as an array, checked: [{ address, name, skills, needs, pushes? }]. Unset or empty: []. */
export function parseList(input) {
	let list = input;
	if (typeof input === 'string' || input === undefined || input === null) {
		if (!String(input ?? '').trim()) return [];
		try { list = JSON.parse(input); } catch { throw new Error('the list of configuration repositories is not JSON'); }
	}
	if (!Array.isArray(list)) throw new Error('the list of configuration repositories is not a JSON array');
	const names = new Set(), links = new Set();
	return list.map((entry, i) => {
		const say = what => new Error(`configuration repository ${i + 1}: ${what}`);
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw say('it is not an object');
		const unknown = Object.keys(entry).filter(k => !['address', 'name', 'skills', 'needs', 'pushes'].includes(k));
		if (unknown.length) throw say(`unknown field ${unknown.join(', ')}`);
		const { address, skills = [], needs = [], pushes } = entry;
		if (!validAddress(address)) throw say('address must be owner/name');
		const name = nameOf(address), key = name.toLowerCase();
		if (name.startsWith('.') || RESERVED.includes(key)) throw say('this repository name cannot be a folder here');
		if (names.has(key)) throw say('two repositories have the same name');
		names.add(key);
		if (!Array.isArray(skills) || !skills.every(s => typeof s === 'string' && s.split('/').every(p => p && p !== '.' && p !== '..'))) throw say('skills must be a list of paths in the repository');
		for (const s of skills) {
			const link = path.posix.basename(s).toLowerCase();
			if (links.has(link)) throw say('two skills have the same last part');
			links.add(link);
		}
		if (!Array.isArray(needs) || !needs.every(validNeed)) throw say('needs must be a list of short names, such as design');
		if (pushes !== undefined && !validPushes(pushes)) throw say('pushes must hold branches (prefixes that end in /) or notes (folders in the repository)');
		return { address, name, skills, needs, ...(pushes && { pushes }) };
	});
}

const lstat = p => { try { return fs.lstatSync(p); } catch { return null; } };
// Takes away (or gives back) the write bit of every folder and file under `dir`; a link inside is never followed.
function writable(dir, on) {
	const s = lstat(dir);
	if (!s || s.isSymbolicLink()) return;
	const mode = on ? s.mode | 0o200 : s.mode & ~0o222;
	if (on) fs.chmodSync(dir, mode);
	if (s.isDirectory()) for (const n of fs.readdirSync(dir)) writable(path.join(dir, n), on);
	if (!on) fs.chmodSync(dir, mode);
}
function remove(dir) {
	writable(dir, true);
	fs.rmSync(dir, { recursive: true, force: true });
}
// A folder that is read only is opened for its own rename and closed again (macOS asks for it).
function move(from, to) {
	const s = fs.lstatSync(from);
	if (!s.isDirectory()) return fs.renameSync(from, to);
	fs.chmodSync(from, s.mode | 0o200);
	fs.renameSync(from, to);
	fs.chmodSync(to, s.mode);
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// One update of a root at a time, among all processes of the machine. A lock of a process that has gone is taken over.
async function lock(root, waitMs) {
	const dir = path.join(root, '.config-repos.lock'), file = path.join(dir, 'pid');
	for (const end = Date.now() + waitMs; ;) {
		try {
			fs.mkdirSync(dir);
			fs.writeFileSync(file, String(process.pid));
			return () => fs.rmSync(dir, { recursive: true, force: true });
		} catch (e) { if (e.code !== 'EEXIST') throw e; }
		let pid = 0;
		try { pid = Number(fs.readFileSync(file, 'utf8')); } catch { /* being written */ }
		const age = Date.now() - (lstat(dir)?.mtimeMs ?? Date.now());
		if (pid ? !alive(pid) || age > LOCK_MS : age > 5000) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
		if (Date.now() >= end) throw new Error('another update holds the lock');
		await sleep(LOCK_POLL_MS);
	}
}

const HEX = /^[0-9a-f]{40}$/;

/**
 * Brings every listed repository under `root` to its main, and links its skills into `skillsDir` (none: no links). token goes to git
 * in its environment only. checkOnly: only asks whether main has moved,
 * and writes nothing. maySwap: asked before a folder is swapped. Resolves with { repos: { <name>: { commit, current, why? } } }.
 */
export async function updateAll({ list, root, skillsDir, env = process.env, token, run = exec, urlFor = a => `https://github.com/${a}.git`, retryMs = 3000, readOnly = true, log = () => {}, checkOnly = false, maySwap = () => true, lockMs = LOCK_MS }) {
	const entries = parseList(list);
	const repos = {};
	const gitEnv = { ...env, ...(token ? { GH_TOKEN: token } : {}), GIT_TERMINAL_PROMPT: '0' };
	const git = async (what, args, timeoutMs = CHECK_MS) => {
		const r = await run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { env: gitEnv, timeoutMs });
		if (r.code !== 0 || r.timedOut) throw new Error(`git ${what} ${r.timedOut ? 'hit the time limit' : `failed (exit ${r.code})`}`);
		return r.stdout.trim();
	};
	const localCommit = async dir => {
		if (!lstat(dir)?.isDirectory() || !lstat(path.join(dir, '.git'))) return null;
		const head = await git('rev-parse', ['-C', dir, 'rev-parse', 'HEAD']).catch(() => '');
		return HEX.test(head) ? head : null;
	};

	// A download that is checked and complete is kept as .<name>.ready until it is swapped in: an asker that stopped waiting costs no
	// second download. .<name>.new is one that was cut off and is never used.
	async function fetchInto(entry, want) {
		const target = path.join(root, entry.name);
		const side = path.join(root, `.${entry.name}.new`), ready = path.join(root, `.${entry.name}.ready`), old = path.join(root, `.${entry.name}.old`);
		remove(side);
		if (await localCommit(ready) !== want) {
			remove(ready);
			try {
				await git('clone', ['clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'main', urlFor(entry.address), side], CLONE_MS);
				if (await git('rev-parse', ['-C', side, 'rev-parse', 'HEAD']) !== want) throw new Error('main moved while it was read');
				await git('remote remove', ['-C', side, 'remote', 'remove', 'origin']);
				if (readOnly) writable(side, false);
				move(side, ready);
			} finally { remove(side); }
		}
		if (!maySwap()) throw new Error('the caller no longer waits, so nothing was swapped');
		remove(old);
		if (lstat(target)) move(target, old);
		move(ready, target);
		remove(old);
	}

	async function one(entry) {
		const target = path.join(root, entry.name);
		const attempt = async () => {
			const out = await git('ls-remote', ['ls-remote', urlFor(entry.address), 'refs/heads/main'], ASK_REMOTE_MS);
			const want = out.split(/\s+/)[0];
			if (!HEX.test(want)) throw new Error('the repository has no main branch');
			const have = await localCommit(target);
			if (checkOnly) return { commit: have, current: have === want };
			if (have !== want) await fetchInto(entry, want);
			return { commit: want, current: true };
		};
		try {
			return await attempt().catch(async e => {
				if (!maySwap()) throw e;
				await sleep(retryMs);
				return attempt();
			});
		} catch (e) {
			log(`configuration repository ${entry.name}: ${e.message}`);
			return { commit: await localCommit(target), current: false, why: e.message };
		}
	}

	function link(entry) {
		const at = path.join(root, entry.name), got = repos[entry.name];
		if (!got.commit) return;
		for (const skill of entry.skills) {
			try {
				const target = path.join(at, skill);
				if (!fs.realpathSync(target).startsWith(`${fs.realpathSync(at)}${path.sep}`)) throw new Error('outside');
				const to = path.join(skillsDir, path.posix.basename(skill));
				let now = null;
				try { now = fs.readlinkSync(to); } catch { /* not a link */ }
				if (now === target) continue;
				// Root runs this where a job can write: what a job left at this name is set aside whole, never opened or followed.
				const there = lstat(to);
				if (there?.isSymbolicLink()) fs.unlinkSync(to);
				else if (there) fs.renameSync(to, path.join(skillsDir, `.${path.basename(to)}.aside-${Date.now()}`));
				fs.symlinkSync(target, to);
			} catch {
				Object.assign(got, { current: false, why: `the skill ${skill} could not be linked` });
				log(`configuration repository ${entry.name}: ${got.why}`);
			}
		}
	}

	let unlock = null;
	try {
		if (!checkOnly) {
			fs.mkdirSync(root, { recursive: true, mode: 0o755 });
			unlock = await lock(root, lockMs);
			// An update cut off between its two renames left the older files aside.
			for (const { name } of entries) {
				const old = path.join(root, `.${name}.old`);
				if (lstat(old) && !lstat(path.join(root, name))) move(old, path.join(root, name));
			}
		}
		await Promise.all(entries.map(async entry => { repos[entry.name] = await one(entry); }));
		if (skillsDir && !checkOnly && entries.some(e => e.skills.length)) {
			// The image has made it, root's, in a folder that is root's too: no job can put a link in its place, and no mode is changed here.
			fs.mkdirSync(skillsDir, { recursive: true });
			entries.forEach(link);
		}
	} catch (e) {
		log(`configuration repositories: ${e.message}`);
		for (const { name } of entries) repos[name] = { commit: repos[name]?.commit ?? null, current: false, why: e.message };
	} finally { unlock?.(); }
	// The order of the list, not of who answered first: /health names a repository by its place.
	return { repos: Object.fromEntries(entries.map(e => [e.name, repos[e.name]])) };
}

/**
 * The root helper's socket. A connection means "update now" and gets the JSON result; nothing sent on it is read. Updates run one at a
 * time, the first at the start. update(waits): waits() says whether the asker is still there.
 */
export function serveHelper({ socketPath = SOCKET, update, log = () => {} }) {
	const failed = e => { log(`configuration update failed: ${e.message}`); return null; };
	let chain = Promise.resolve();
	fs.rmSync(socketPath, { force: true });
	const server = net.createServer(socket => {
		socket.on('error', () => {});
		socket.resume();
		const waits = () => !socket.destroyed && !socket.readableEnded;
		chain = chain.then(async () => {
			if (!waits()) return;
			socket.end(JSON.stringify(await update(waits)));
		}).catch(e => { failed(e); socket.destroy(); });
	});
	const first = (chain = chain.then(() => update(() => true)).catch(failed));
	const listening = new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
	return { server, first, listening, close: () => new Promise(r => server.close(r)) };
}

/** Asks the helper for an update. connectWaitMs: how long to wait for a helper that is not up yet. Rejects in bounded time. */
export function askHelper({ socketPath = SOCKET, askMs = ASK_MS, connectWaitMs = 0, pollMs = 100 } = {}) {
	const until = Date.now() + connectWaitMs;
	return new Promise((resolve, reject) => {
		let socket = null, again = null;
		const end = (error, value) => { clearTimeout(timer); clearTimeout(again); socket?.destroy(); if (error) reject(error); else resolve(value); };
		const timer = setTimeout(() => end(new Error('the update helper did not answer in time')), Math.max(askMs, connectWaitMs));
		const connect = () => {
			let text = '', connected = false;
			socket = net.connect(socketPath);
			socket.on('connect', () => { connected = true; });
			socket.on('data', d => { text += d; });
			socket.on('error', () => {
				if (!connected && Date.now() < until) again = setTimeout(connect, pollMs);
				else end(new Error('the update helper is not there'));
			});
			socket.on('end', () => {
				try {
					const answer = JSON.parse(text);
					if (!answer?.repos) throw new Error('no result');
					end(null, answer);
				} catch { end(new Error('the update helper gave no result')); }
			});
		};
		connect();
	});
}

// One run at a time; every caller that arrives while one runs shares the next one, which starts after their arrival.
function shared(run) {
	let running = null, queued = null;
	const start = () => (running = run().finally(() => { running = null; }));
	return () => {
		if (!running) return start();
		queued ??= running.catch(() => {}).then(() => { queued = null; return start(); });
		return queued;
	};
}

/**
 * What the receiver holds of the list: null when none is set (the feature is off). before(busy, ms) runs before a job starts and resolves
 * with the state of each repository, within ms; busy says that other jobs run or start. behind(need, state) names what a job with that need lacks.
 * A Mac updates itself, also under running jobs; a Linux cell asks its root helper, and only when it is not busy.
 */
export function receiverRepos({ text, mac, env, root, socketPath, askMs, update = updateAll, urlFor, retryMs, log = () => {} }) {
	if (!String(text ?? '').trim()) return null;
	let entries;
	try { entries = parseList(text); } catch (e) {
		log(e.message);
		// What a job needs cannot be known from a list that cannot be read: every job with a need is refused.
		return { start: async () => {}, before: async () => ({}), behind: need => (need ? ['(the list of configuration repositories cannot be read)'] : []), health: () => ({}), sheet: () => ({}), stop: () => {} };
	}
	if (!entries.length) return null;
	const dir = root ?? (mac ? path.join(env.HOME, '.outcome-factory', 'pins') : ROOT);
	const common = { list: entries, root: dir, env, log, ...(urlFor && { urlFor }), ...(retryMs !== undefined && { retryMs }) };
	let updated = {}, shown = {}, timer = null;
	const failed = why => Object.fromEntries(entries.map(e => [e.name, { commit: shown[e.name]?.commit ?? null, current: false, why }]));
	// A helper ask that is given up closes its connection, so that update swaps nothing afterwards.
	const ask = mac ? shared(() => update(common)) : (connectWaitMs, ms = Infinity) => askHelper({ socketPath, askMs: Math.min(askMs ?? ASK_MS, ms), connectWaitMs });
	const refresh = async (connectWaitMs, ms) => {
		try { updated = shown = (await ask(connectWaitMs, ms)).repos; }
		catch (e) { log(`configuration repositories: ${e.message}`); updated = shown = failed(e.message); }
		return shown;
	};
	const before = async (busy, ms = ASK_MS) => {
		if (!mac && !busy) return refresh(undefined, ms);
		let repos;
		try {
			// A Mac's update goes on after this start: it may swap under running jobs.
			if (mac) return await within(refresh(), ms);
			// Running jobs keep their files: nothing is swapped, and a copy is current only if the last update said so and main has not moved.
			({ repos } = await within(update({ ...common, checkOnly: true }), ms));
		} catch (e) {
			log(`configuration repositories: ${e.message}`);
			return failed(e.message);
		}
		shown = Object.fromEntries(entries.map(({ name }) => [name, { ...repos[name], current: !!repos[name]?.current && !!updated[name]?.current }]));
		return shown;
	};
	const each = key => Object.fromEntries(entries.map(({ name }, i) => [key(name, i), { commit: shown[name]?.commit ?? null, current: !!shown[name]?.current }]));
	return {
		/** At the receiver's start: a Linux cell waits for the helper's first copies; a Mac updates on its own and then on a timer. */
		start: async ({ everyMs = EVERY_MS, waitMs = START_WAIT_MS } = {}) => {
			if (!mac) return void await refresh(waitMs);
			refresh();
			timer = setInterval(refresh, everyMs);
			timer.unref();
		},
		before,
		swapsUnderJobs: mac,
		behind: (need, state) => (need ? entries.filter(e => e.needs.includes(need) && !state[e.name]?.current).map(e => e.name) : []),
		health: () => each((name, i) => String(i + 1)),
		sheet: () => each(name => name),
		stop: () => clearInterval(timer),
	};
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.umask(0o022);
	const { CELL_CONFIG_REPOS: text, ...env } = process.env;
	const token = fs.readFileSync(0, 'utf8').trim(); // start.sh writes it there, so it is in no argument and no variable
	const log = line => process.stderr.write(`[cell] ${line}\n`);
	try {
		const list = parseList(text);
		if (list.length) {
			const helper = serveHelper({ log, update: maySwap => updateAll({ list, root: ROOT, skillsDir: SKILLS_DIR, env, token, maySwap, log }) });
			await helper.listening;
			fs.chmodSync(SOCKET, 0o666); // the cell's user connects; the socket takes no path, address or command
		}
	} catch (e) { log(e.message); process.exitCode = 1; }
}
