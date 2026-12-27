// GitHub reads with a lent token. The receiver asks this machine's own Pool Shark for a read token of the GitHub Apps whose ids and
// keys are in this machine's own key store, and keeps it in a file that the job's `gh` (gh-read.mjs) reads at each call. So a job never
// holds the key store's sign-in, and a token that ends while the job runs is replaced in the file. Off unless CELL_GH_READ_APPS is set.
//   CELL_GH_READ_APPS  { "<app name>": "<item title>" }, items of the vault OP_VAULT with the fields `app id`, `private key` and,
//                      when the App is on more than one account, `installation id`
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec as defaultExec, stateFolder, writeState } from './lib.mjs';

export const GROUP = 'github-reads';
const APP_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SHIM = fileURLToPath(new URL('./gh-read.mjs', import.meta.url));
const LEND_MS = 60_000;
const API = 'https://api.github.com';
const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;

/** Pool Shark's settings and group file for lending: the App keys come from 1Password Connect, read by Pool Shark itself. */
export function lendSettings({ apps, host, vault, stateDir }) {
	const names = Object.keys(apps);
	if (!names.length || !names.every(n => APP_RE.test(n) && typeof apps[n] === 'string' && apps[n])) throw new Error('CELL_GH_READ_APPS must be { "<app name>": "<item title>" }');
	const refs = Object.fromEntries(names.flatMap(n => [['ID', 'app id'], ['PRIVATE_KEY', 'private key'], ['INSTALLATION_ID', 'installation id']]
		.map(([part, field]) => [`GITHUB_APP_${n.toUpperCase()}_${part}`, { vault, item: apps[n], field }])));
	return {
		config: { stateDir, secrets: { adapter: '1password', onePassword: { mode: 'connect', connectUrl: host, refs } }, updates: 'off', claims: { mode: 'off' } },
		groups: { groups: { [GROUP]: names }, default: GROUP },
	};
}

/**
 * null when CELL_GH_READ_APPS is not set. Else { bin, values, lend }: bin is the folder of the `gh` to put first on PATH, values
 * every token lent so far (to mask), and lend() gives { file } with a token in it, or { why } when none can be lent.
 */
export function createLender({ env, stateDir, exec = defaultExec, fetchImpl = fetch, now = Date.now }) {
	if (!env.CELL_GH_READ_APPS?.trim()) return null;
	const dir = path.join(stateDir, 'gh-lend'), bin = path.join(dir, 'bin'), file = path.join(dir, 'token');
	const configFile = path.join(dir, 'config.json');
	const values = [];
	let settled = false, held = null, flying = null;
	stateFolder(dir);
	fs.rmSync(file, { force: true });
	const real = String(env.PATH ?? '').split(path.delimiter).filter(d => d && path.resolve(d) !== bin).map(d => path.join(d, 'gh')).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });
	if (real) {
		stateFolder(bin);
		// With no token file the real gh is run at once, with no node start.
		fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n[ -r "\${CELL_GH_TOKEN_FILE:-}" ] || exec ${quote(real)} "$@"\nexec ${quote(process.execPath)} --no-warnings ${quote(SHIM)} ${quote(real)} "$@"\n`, { mode: 0o700 });
	}

	// The vault's name: Pool Shark finds a vault by its name only, and OP_VAULT may be its id.
	async function vaultName() {
		if (!/^[a-z0-9]{26}$/.test(env.OP_VAULT)) return env.OP_VAULT;
		const r = await fetchImpl(`${env.OP_CONNECT_HOST.replace(/\/$/, '')}/v1/vaults/${env.OP_VAULT}`, { headers: { authorization: `Bearer ${env.OP_CONNECT_TOKEN}` }, signal: AbortSignal.timeout(10_000) });
		const name = r.ok ? (await r.json()).name : null;
		if (!name) throw new Error('the vault of OP_VAULT was not found');
		return name;
	}

	async function settle() {
		if (settled) return;
		if (!env.OP_CONNECT_HOST || !env.OP_CONNECT_TOKEN || !env.OP_VAULT) throw new Error('lending needs OP_CONNECT_HOST, OP_CONNECT_TOKEN and OP_VAULT');
		let apps;
		try { apps = JSON.parse(env.CELL_GH_READ_APPS); } catch { apps = {}; }
		const { config, groups } = lendSettings({ apps: apps ?? {}, host: env.OP_CONNECT_HOST, vault: await vaultName(), stateDir: dir });
		writeState(configFile, JSON.stringify(config));
		writeState(path.join(dir, 'linear-pools.json'), JSON.stringify(groups)); // Pool Shark's name for its group file
		settled = true;
	}

	// The key store's sign-in goes to these Pool Shark calls only, in their environment.
	const pool = args => exec('poolshark', args, {
		env: { PATH: env.PATH, HOME: env.HOME, OP_CONNECT_TOKEN: env.OP_CONNECT_TOKEN, POOLSHARK_CONFIG: configFile, POOLSHARK_STATE_DIR: dir, POOLSHARK_NO_FORWARD: '1' },
		timeoutMs: LEND_MS,
	});

	// Pool Shark lends the App with the most calls left, as told here. The question costs no call.
	async function report(lease, token) {
		const r = await fetchImpl(`${API}/rate_limit`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'outcome-factory-cell' }, signal: AbortSignal.timeout(10_000) });
		if (!r.ok) return;
		const { core, graphql } = (await r.json()).resources;
		const least = graphql.remaining < core.remaining ? graphql : core;
		await pool(['report', lease, '--remaining', String(least.remaining), '--reset-at', String(least.reset)]);
	}

	async function ask() {
		try {
			if (!real) throw new Error('there is no gh on this machine');
			await settle();
			// --keep: the same token again while it has time and calls left, else a new one.
			const r = await pool(['lend', GROUP, '--keep', 'cell']);
			let got = null;
			try { got = JSON.parse(r.stdout); } catch { /* a refusal prints no JSON */ }
			if (r.code !== 0 || !got?.secret) throw new Error(String(r.stderr).split('\n').filter(Boolean).at(-1) ?? `poolshark lend gave no token (exit ${r.code})`);
			if (!values.includes(got.secret)) values.push(got.secret);
			held = { end: Date.parse(got.lease_ends_at) };
			writeState(file, got.secret);
			await report(got.lease, got.secret).catch(() => {});
			return { file };
		} catch (e) {
			// The token in the file still works until its end.
			if (held && held.end - now() > 60_000) return { file };
			held = null;
			fs.rmSync(file, { force: true });
			return { why: String(e?.message ?? e).slice(0, 200) };
		}
	}
	// Jobs that ask at the same time make one lend.
	const lend = () => (flying ??= ask().finally(() => { flying = null; }));
	return { bin: real ? bin : null, values, lend };
}
