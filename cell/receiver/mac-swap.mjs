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

/**
 * { command(), version(), alarms(), check(), start(), stop() }. node and cli: the pinned copy. repo: owner/name of Pool Shark on
 * GitHub. env: what npm and the self-test get, no secret.
 */
export async function createSwap({ stateDir, node, cli, repo, env, run = exec, fetchImpl = fetch, log = () => {}, pauseMs = 1000, intervalMs = HOUR_MS }) {
	const pointer = path.join(stateDir, 'poolshark-use.json');
	const pinnedVersion = (await run(node, [cli, '--version'], { env, timeoutMs: 30_000 }).catch(() => ({ code: 1 }))).stdout?.trim();
	const pinned = { version: SEMVER.test(pinnedVersion ?? '') ? pinnedVersion : null, command: [node, cli] };
	let current = pinned;
	// A release this service took before it was restarted stays in use, unless the pinned copy has since passed it.
	try {
		const saved = JSON.parse(fs.readFileSync(pointer, 'utf8'));
		if (SEMVER.test(saved.version) && fs.existsSync(saved.command?.[0]) && (!pinned.version || compare(saved.version, pinned.version) > 0)) current = saved;
	} catch { /* none yet */ }
	const failed = new Set(), alarms = [];
	let timer = null, checking = null;

	async function once() {
		if (!current.version) return; // no version to take a major from: the pinned copy is used until it says one
		const major = Number(current.version.split('.')[0]);
		const version = await newestRelease({ repo, major, name: 'Pool Shark', fetchImpl, log, pauseMs });
		if (!version || compare(version, current.version) <= 0 || failed.has(version)) return;
		const dir = path.join(stateDir, 'poolshark-releases', version);
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			const done = await install({ version, dir, get: downloader({ fetchImpl, pauseMs }), env: { ...env, POOLSHARK_NO_FORWARD: '1' }, run });
			const from = current.version;
			current = { version, command: [path.join(done.bin, 'poolshark')] };
			writeState(pointer, `${JSON.stringify(current)}\n`);
			log(`Pool Shark ${version} is used from the next job on (was ${from})`);
		} catch (e) {
			fs.rmSync(dir, { recursive: true, force: true });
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
