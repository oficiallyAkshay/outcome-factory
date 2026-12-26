// Pool Shark at the start of a Linux cell: the latest published release of the major version in tools.json, else the one before it.
// It is the package Pool Shark's own updater takes: the npm package of the release, checked against npm's sha512, then its self-test.
// Many cells start at once from shared addresses, so nothing here calls api.github.com: only the release pages, the feed and npm.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exec, stateFolder } from './lib.mjs';

export const REGISTRY = 'https://registry.npmjs.org/poolshark';
const FETCH_MS = 15_000;
const NPM_MS = 60_000;
const CHECK_MS = 30_000;
const MAX_PAGES = 30; // ten releases a page

// Only a plain vX.Y.Z tag: a prerelease such as v1.0.0-rc.1 never matches.
const TAG = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/;
const parts = v => v.split('.').map(Number);
const compare = (a, b) => { const x = parts(a), y = parts(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

// One download with a time limit, body included, and one more try.
function downloader({ fetchImpl, pauseMs }) {
	return async (url, read, options = {}) => {
		for (let left = 1; ; left--) {
			try {
				const r = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(FETCH_MS) });
				if (r.status >= 400 && r.status !== 404) throw new Error(`answered ${r.status}`);
				return await read(r);
			} catch (e) {
				if (!left) throw new Error(`${url}: ${e.message}`);
				await new Promise(resolve => setTimeout(resolve, pauseMs));
			}
		}
	};
}
const text = r => r.status === 404 ? '' : r.text();

/** The published releases of one major version, newest first. */
async function* published({ get, repo, major, log }) {
	const releases = `https://github.com/${repo}/releases`;
	const ours = v => parts(v)[0] === major;
	// GitHub's own "latest" is never a draft, a prerelease or a tag with no release, so it needs no other check.
	const latest = await get(`${releases}/latest`, r => TAG.exec(r.headers.get('location') ?? '')?.[1] ?? null, { redirect: 'manual' })
		.catch(e => { log(`Pool Shark: ${e.message}; the feed is read instead`); return null; });
	let last = latest && ours(latest) ? latest : null;
	if (last) yield last;
	for (let page = 0, after = ''; page < MAX_PAGES; page++) {
		const feed = await get(`${releases}.atom${after && `?after=${encodeURIComponent(after)}`}`, text);
		const links = [...feed.matchAll(/<link rel="alternate" type="text\/html" href="([^"]+\/releases\/tag\/([^"/]+))"/g)];
		if (!links.length) return;
		for (const v of links.map(l => TAG.exec(l[1])?.[1]).filter(v => v && ours(v)).sort(compare).reverse()) {
			if (last && compare(v, last) >= 0) continue;
			// The feed also lists prereleases, and tags with no release or only a draft. The page of each says which it is.
			const html = await get(`${releases}/tag/v${v}`, text);
			if (!/<\/a>\s*released this\b/.test(html) || />\s*Pre-release\s*</.test(html)) continue;
			last = v;
			yield v;
		}
		after = decodeURIComponent(links.at(-1)[2]);
	}
}

async function install({ version, dir, get, env, run }) {
	const { dist } = await get(`${REGISTRY}/${version}`, async r => r.status === 404 ? {} : r.json());
	if (!dist) throw new Error('npm does not have it');
	if (!/^sha512-/.test(dist.integrity ?? '')) throw new Error('npm gives no sha512 for it');
	if (!dist.attestations?.provenance) throw new Error('it has no provenance');
	if (!String(dist.tarball).startsWith(`${REGISTRY}/-/`)) throw new Error('its package is not on npm');
	const body = await get(dist.tarball, async r => Buffer.from(await r.arrayBuffer()));
	if (`sha512-${createHash('sha512').update(body).digest('base64')}` !== dist.integrity) throw new Error('the download does not match its sha512');
	stateFolder(dir);
	const file = path.join(dir, 'poolshark.tgz');
	fs.writeFileSync(file, body);
	const npm = await run('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', file], { env, timeoutMs: NPM_MS });
	if (npm.code !== 0) throw new Error(`npm install failed (exit ${npm.code})`);
	fs.rmSync(file);
	const bin = path.join(dir, 'node_modules', '.bin');
	const check = args => run(path.join(bin, 'poolshark'), args, { env, timeoutMs: CHECK_MS });
	const said = await check(['--version']);
	if (said.code !== 0 || said.stdout.trim() !== version) throw new Error(`its command does not say ${version} (exit ${said.code})`);
	// Exit 3 is a fault of the machine only, such as a login that cannot be read: the code itself passed.
	const test = await check(['self-test', '--json']);
	if (test.code !== 0 && test.code !== 3) throw new Error(`its self-test failed (exit ${test.code})`);
	return { version, bin };
}

/**
 * Installs Pool Shark in its own folder under `root`, which is emptied first. Resolves with { version, bin } (bin: the folder for
 * the PATH) or, when two releases failed or none was found, with { failed: [reason] }. repo: owner/name on GitHub. env: what npm and
 * the check get, no secret.
 */
export async function installPoolshark({ root, repo, major, env, fetchImpl = fetch, run = exec, log = () => {}, now = Date.now, pauseMs = 1000 }) {
	const started = now();
	const took = () => `${((now() - started) / 1000).toFixed(1)} s`;
	const get = downloader({ fetchImpl, pauseMs });
	const childEnv = { ...env, POOLSHARK_NO_FORWARD: '1' };
	const failed = [];
	try {
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('CELL_POOLSHARK_REPO names no repository');
		if (!Number.isInteger(major)) throw new Error('tools.json names no major version');
		fs.rmSync(root, { recursive: true, force: true });
		for await (const version of published({ get, repo, major, log })) {
			const dir = path.join(root, version);
			try {
				const done = await install({ version, dir, get, env: childEnv, run });
				log(`Pool Shark ${version} installed in ${took()}`);
				return done;
			} catch (e) {
				fs.rmSync(dir, { recursive: true, force: true });
				failed.push(`${version}: ${e.message}`);
				log(`Pool Shark ${failed.at(-1)}`);
			}
			if (failed.length === 2) break;
		}
		if (!failed.length) failed.push(`no published release of major version ${major} was found`);
	} catch (e) { failed.push(e.message); }
	log(`Pool Shark is not installed after ${took()}`);
	return { failed: [`Pool Shark could not be installed: ${failed.join('; ')}`] };
}
