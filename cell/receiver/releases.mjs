// What the programs a Linux cell takes at its start share (poolshark.mjs, spillproof.mjs): the latest published release of one major
// version, else an older one. Many cells start at once from shared addresses, so nothing here calls api.github.com: only the
// release pages and the feed.
import fs from 'node:fs';
import path from 'node:path';

const FETCH_MS = 15_000;
const MAX_PAGES = 30; // ten releases a page

// Only a plain vX.Y.Z tag: a prerelease such as v1.0.0-rc.1 never matches.
const TAG = /\/releases\/tag\/v(\d+\.\d+\.\d+)$/;
const parts = v => v.split('.').map(Number);
export const compare = (a, b) => { const x = parts(a), y = parts(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

// One download with a time limit, body included, and one more try.
export function downloader({ fetchImpl, pauseMs }) {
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
async function* published({ get, repo, major, name, log }) {
	const releases = `https://github.com/${repo}/releases`;
	const ours = v => parts(v)[0] === major;
	// GitHub's own "latest" is never a draft, a prerelease or a tag with no release, so it needs no other check.
	const latest = await get(`${releases}/latest`, r => TAG.exec(r.headers.get('location') ?? '')?.[1] ?? null, { redirect: 'manual' })
		.catch(e => { log(`${name}: ${e.message}; the feed is read instead`); return null; });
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

/** The newest published release of one major version, or null. Nothing is installed and nothing is emptied. */
export async function newestRelease({ repo, major, name, fetchImpl = fetch, log = () => {}, pauseMs = 1000 }) {
	const get = downloader({ fetchImpl, pauseMs });
	for await (const version of published({ get, repo, major, name, log })) return version;
	return null;
}

/**
 * Empties `root`, then gives the newest release to `install({ version, dir, get })`, and the one before it when that throws, up to
 * `tries` releases. Resolves with what install returned or, when they all failed or none was found, with { failed: [reason] }.
 * repo: owner/name on GitHub. setting: the variable that names it. did: what the log says was done.
 */
export async function installRelease({ name, setting, did, root, repo, major, install, tries = 2, fetchImpl = fetch, log = () => {}, now = Date.now, pauseMs = 1000 }) {
	const started = now();
	const took = () => `${((now() - started) / 1000).toFixed(1)} s`;
	const get = downloader({ fetchImpl, pauseMs });
	const failed = [];
	try {
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error(`${setting} names no repository`);
		if (!Number.isInteger(major)) throw new Error('tools.json names no major version');
		fs.rmSync(root, { recursive: true, force: true });
		for await (const version of published({ get, repo, major, name, log })) {
			const dir = path.join(root, version);
			try {
				const done = await install({ version, dir, get });
				if (failed.length) log(`${name} ${version} is used and not the newest release, which failed: ${failed.join('; ')}`);
				log(`${name} ${version} ${did} in ${took()}`);
				return done;
			} catch (e) {
				fs.rmSync(dir, { recursive: true, force: true });
				failed.push(`${version}: ${e.message}`);
				log(`${name} ${failed.at(-1)}`);
			}
			if (failed.length === tries) break;
		}
		if (!failed.length) failed.push(`no published release of major version ${major} was found`);
	} catch (e) { failed.push(e.message); }
	log(`${name} is not ${did} after ${took()}`);
	return { failed: [`${name} could not be ${did}: ${failed.join('; ')}`] };
}
