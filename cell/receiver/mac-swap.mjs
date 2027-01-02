// Pool Shark on a Mac, kept current by the job service itself. The pinned copy (cell/tools.json) is where it starts; each hour the
// newest release of the same major version is installed beside it and checked there (the package, its sha512, then its self-test).
// Only a release that passes is used, and only by the jobs that start after it: a job keeps the command it started with.
// A major version is never taken by itself. A release that fails leaves the version in use and gives one alarm for that release.
import fs from 'node:fs';
import path from 'node:path';
import { exec, stateFolder, writeState } from './lib.mjs';
import { install } from './poolshark.mjs';
import { compare, downloader, newestRelease } from './releases.mjs';

const HOUR_MS = 60 * 60_000;
const SEMVER = /^\d+\.\d+\.\d+$/;
const q = s => `'${String(s).replaceAll("'", "'\\''")}'`;

/**
 * The text of the command shim a job runs as `poolshark`. Its second line names the release as its tag, and the program it runs
 * lies in the folder of that release (poolshark-releases/<version>), so a release folder and a tag name the same thing.
 */
export const shimText = ({ version, command }) => `#!/bin/sh\n# Pool Shark ${version ?? 'unknown'}${version ? ` (tag v${version})` : ''}\nexec ${command.map(q).join(' ')} "$@"\n`;
const writeShim = (file, use) => {
	if (!file) return;
	const tmp = `${file}.${process.pid}.tmp`;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(tmp, shimText(use), { mode: 0o700 });
	fs.renameSync(tmp, file);
};

/** The release this service took last and that is still on disk, or null. */
export function readPointer(stateDir) {
	try {
		const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'poolshark-use.json'), 'utf8'));
		return SEMVER.test(saved.version) && fs.existsSync(saved.command?.[0]) ? saved : null;
	} catch { return null; }
}

// Installs one release beside the others and checks it there (package, sha512, self-test); only then is the pointer moved.
async function take({ stateDir, version, env, run, fetchImpl, pauseMs }) {
	const dir = path.join(stateDir, 'poolshark-releases', version);
	try {
		fs.rmSync(dir, { recursive: true, force: true });
		const done = await install({ version, dir, get: downloader({ fetchImpl, pauseMs }), env: { ...env, POOLSHARK_NO_FORWARD: '1' }, run });
		const use = { version, command: [path.join(done.bin, 'poolshark')] };
		writeState(path.join(stateDir, 'poolshark-use.json'), `${JSON.stringify(use)}\n`);
		return use;
	} catch (e) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw e;
	}
}

/**
 * What a Mac installs for Pool Shark: the release in use when it passes, else the newest release of the major version (at least
 * `min`, the first one whose text-only jobs get no tools). Resolves with { version, command }; throws when none can be taken.
 */
export async function ensureRelease({ stateDir, repo, major, min, env, run = exec, fetchImpl = fetch, log = () => {}, pauseMs = 1000 }) {
	stateFolder(stateDir);
	const saved = readPointer(stateDir);
	if (saved && Number(saved.version.split('.')[0]) === major && (!min || compare(saved.version, min) >= 0)) return saved;
	const version = await newestRelease({ repo, major, name: 'Pool Shark', fetchImpl, log, pauseMs });
	if (!version || (min && compare(version, min) < 0)) throw new Error(`no Pool Shark release of version ${major} from ${min ?? 'any'} on is published`);
	return take({ stateDir, version, env, run, fetchImpl, pauseMs });
}

/**
 * { command(), version(), alarms(), check(), start(), stop() }. node and cli: the pinned copy. repo: owner/name of Pool Shark on
 * GitHub. env: what npm and the self-test get, no secret.
 */
export async function createSwap({ stateDir, node, cli, repo, env, shim = null, run = exec, fetchImpl = fetch, log = () => {}, pauseMs = 1000, intervalMs = HOUR_MS }) {
	const pinnedVersion = (await run(node, [cli, '--version'], { env, timeoutMs: 30_000 }).catch(() => ({ code: 1 }))).stdout?.trim();
	const pinned = { version: SEMVER.test(pinnedVersion ?? '') ? pinnedVersion : null, command: [node, cli] };
	let current = pinned;
	// A release this service took before it was restarted stays in use, unless the pinned copy has since passed it.
	const saved = readPointer(stateDir);
	if (saved && (!pinned.version || compare(saved.version, pinned.version) > 0)) current = saved;
	if (current.version) writeShim(shim, current); // the command shim a job runs follows the same release
	const failed = new Set(), alarms = [];
	let timer = null, checking = null;

	async function once() {
		if (!current.version) return; // no version to take a major from: the pinned copy is used until it says one
		const major = Number(current.version.split('.')[0]);
		const version = await newestRelease({ repo, major, name: 'Pool Shark', fetchImpl, log, pauseMs });
		if (!version || compare(version, current.version) <= 0 || failed.has(version)) return;
		try {
			const from = current.version;
			current = await take({ stateDir, version, env, run, fetchImpl, pauseMs });
			writeShim(shim, current);
			log(`Pool Shark ${version} is used from the next job on (was ${from})`);
		} catch (e) {
			failed.add(version);
			alarms.push(`Pool Shark ${version} is not used: ${e.message}; ${current.version} stays in use`);
			log(alarms.at(-1));
		}
	}
	// One look at a time; a fault in it (the network) is logged and tried again at the next hour.
	const check = () => checking ??= once().catch(e => log(`Pool Shark update check: ${e.message}`)).finally(() => { checking = null; });
	stateFolder(stateDir);
	return {
		command: () => [...current.command],
		version: () => current.version,
		alarms: () => [...alarms],
		check,
		start() { check(); timer = setInterval(check, intervalMs); timer.unref?.(); },
		stop() { clearInterval(timer); },
	};
}
