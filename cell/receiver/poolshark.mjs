// Pool Shark at the start of a Linux cell: the latest published release of the major version in tools.json, else the one before it.
// It is the package Pool Shark's own updater takes: the npm package of the release, checked against npm's sha512, then its self-test.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exec, stateFolder } from './lib.mjs';
import { installRelease } from './releases.mjs';

export const REGISTRY = 'https://registry.npmjs.org/poolshark';
const NPM_MS = 60_000;
const CHECK_MS = 30_000;

export async function install({ version, dir, get, env, run }) {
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
export const installPoolshark = ({ env, run = exec, ...rest }) => installRelease({
	...rest, name: 'Pool Shark', setting: 'CELL_POOLSHARK_REPO', did: 'installed',
	install: ({ version, dir, get }) => install({ version, dir, get, env: { ...env, POOLSHARK_NO_FORWARD: '1' }, run }),
});
