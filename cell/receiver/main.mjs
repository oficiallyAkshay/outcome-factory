// The cell's start: the logins go to the account switcher and leave this process's environment, Pool Shark gets its settings,
// a Linux cell installs Pool Shark (./poolshark.mjs) and waits for its clone of Spillproof (./spillproof.mjs), then the service listens.
// A cell has no private name: the repositories, the token and the keys' names are all variables.
//   CELL_TOKEN  CELL_LOGIN_ITEMS, CELL_CLAUDE_TOKENS or CELL_ACCOUNT_EXPORT  CELL_REPOS  CELL_SPILLPROOF_LIST_COMMAND  CELL_SPILLPROOF_HASHES
//   OP_CONNECT_HOST  OP_CONNECT_TOKEN  OP_VAULT  OP_ITEM (the one vault; every job gets every key of it: ./keys.mjs)
//   CELL_GH_READ_APPS (optional, gh-lend.mjs)  CELL_CONFIG_REPOS (optional: the configuration repositories, config-repos.mjs)
//   CELL_POOL_CREDIT (optional: where Pool Shark reads credit keys, pool-credit.mjs)
//   CELL_START_CHECK  CELL_MACHINE (optional: a command that must pass before each job, and the name its records give the machine)
//   CELL_SLOTS  CELL_CALL_SLOTS  CELL_SCRATCH  CELL_HOST  PORT  CELL_LOGIN_POOL  CELL_POOLSHARK_REPO  CELL_SPILLPROOF_REPO (the image sets both)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createService, jobEnv } from './index.mjs';
import { createCheckouts } from './checkout.mjs';
import { createLender } from './gh-lend.mjs';
import { startLogins } from './login-items.mjs';
import { sheet } from './sheet.mjs';
import { cellVersion, toolList, toolFailures, loginFailures, keyFailures, diskFailures } from './checks.mjs';
import { keyProvider } from './keys.mjs';
import { writeList } from './screen.mjs';
import { pushRules, receiverRepos } from './config-repos.mjs';
import { creditSettings } from './pool-credit.mjs';
import { installPoolshark } from './poolshark.mjs';
import { createSwap } from './mac-swap.mjs';
import { ROOT, settleInstalled, spillproofResult } from './spillproof.mjs';
import os from 'node:os';
import { startCheck } from '../../src/start-check.mjs';
import { browserStateDir } from './sheet.mjs';
import { exec, retiring, repoList, stateFolder, writeState } from './lib.mjs';

const LOGIN_VARS = ['CELL_CLAUDE_TOKENS', 'CELL_ACCOUNT_EXPORT', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/** Pool Shark's settings: the pool of logins through cswap, or with none imported the machine's own login. */
export const poolConfig = (cswapPath, credit = null) => ({ ...(cswapPath ? { cswapPath } : { ownLogin: true }), secrets: { adapter: 'env' }, ...credit, settingsChannelEnv: 'CELL_JOB_SETTINGS', updates: 'off', claims: { mode: 'off' } });

/** The limits of the jobs that run at once. CELL_CALL_SLOTS is for jobs with no repository; not set, they share CELL_SLOTS, which is then 1 or more. */
export function slotLimits(env) {
	const calls = String(env.CELL_CALL_SLOTS ?? '').trim();
	const slots = Math.max(1, Number(env.CELL_SLOTS) || 1);
	if (!calls) return { slots };
	if (!/^\d{1,4}$/.test(calls)) throw new Error('CELL_CALL_SLOTS must be a whole number, 0 or more');
	return { slots: String(env.CELL_SLOTS ?? '').trim() === '0' ? 0 : slots, callSlots: Number(calls) };
}

const onPath = (name, env) => String(env.PATH ?? '').split(path.delimiter).map(d => path.join(d, name)).find(f => path.isAbsolute(f) && fs.existsSync(f));

// The settings of the worker browser of this Mac (the shape of adapters.agent.browser) in CELL_BROWSER; none: a job that names the browser is refused.
export function browserJobOf(env) {
	let browser = null; try { browser = JSON.parse(env.CELL_BROWSER || 'null'); } catch { /* none */ }
	// The browser code is the engine's, and the image of a Railway cell holds none of it: a Mac names its file in CELL_BROWSER_MODULE (cell/mac.mjs).
	return async ({ request, signal }) => {
		if (!browser || !env.CELL_BROWSER_MODULE) return { ok: false, code: 'browser-down', reason: 'no worker browser is set up on this Mac' };
		return (await import(pathToFileURL(env.CELL_BROWSER_MODULE).href)).startBrowserJob({ browser, request, stateDir: browserStateDir(env), signal });
	};
}

// A Mac with `browser` in its settings makes its first cookie import and check at its start, then the routine check each hour (src/receiver-browser.mjs keepBrowser).
export async function keepBrowserOf(env, log) {
	let browser = null; try { browser = JSON.parse(env.CELL_BROWSER || 'null'); } catch { /* none */ }
	if (!browser?.app || !env.CELL_BROWSER_MODULE) return null;
	try { return (await import(pathToFileURL(env.CELL_BROWSER_MODULE).href)).keepBrowser({ browser, stateDir: browserStateDir(env), log: text => log(text) }); }
	catch (e) { log(`the browser check could not start: ${e?.message ?? e}`); return null; }
}

/** Calls onGone once the parent process is no longer the one that started this one (the process id of the parent changes when it ends). */
export function watchParent({ ppid, onGone, pollMs = 1000 }) {
	const first = ppid();
	const timer = setInterval(() => { if (ppid() !== first) { clearInterval(timer); onGone(); } }, pollMs);
	return timer;
}

/**
 * Resolves when the service is to close. A Mac hands over at the first stop: the port is freed at once, the running jobs go on and keep
 * their folders, and a new service takes new jobs while they end. A second stop stops the running jobs. A Linux cell has no second
 * service, so it drains and keeps the port. SIGUSR2 (a change of version) and the end of the launcher hand over the same way.
 */
export function handleStops({ service, machine, proc = process, ppid = () => process.ppid, pollMs = 1000 }) {
	return new Promise(resolve => {
		let signals = 0, handed = false, watch = null;
		const hand = () => { clearInterval(watch); if (!handed) { handed = true; service.retire().then(resolve); } };
		const stop = () => { if (signals++) service.stopAll(); else if (machine) hand(); else service.drain().then(resolve); };
		proc.on('SIGUSR2', hand);
		proc.on('SIGTERM', stop);
		proc.on('SIGINT', stop);
		// Its launcher is gone (ended, or killed with no signal to pass on): hand over all the same, or the port stays taken.
		if (machine) watch = watchParent({ ppid, onGone: hand, pollMs });
	});
}

async function main(env = process.env) {
	const log = text => process.stderr.write(`[cell] ${text}\n`);
	if (!env.CELL_TOKEN) { log('CELL_TOKEN is not set'); return 1; }
	let limits;
	try { limits = slotLimits(env); } catch (e) { log(e.message); return 1; }
	// machine: a Mac's own pool of logins, already in its account switcher; nothing is imported there.
	const machine = env.CELL_LOGIN_POOL === 'machine';
	const login = machine ? { ok: true, accounts: 0 } : await startLogins({ env, exec, log });
	for (const name of LOGIN_VARS) delete env[name];
	const stateDir = env.POOLSHARK_STATE_DIR ?? '/var/lib/poolshark';
	const scratch = env.CELL_SCRATCH || '/scratch';
	stateFolder(stateDir);
	env.POOLSHARK_STATE_DIR = stateDir;
	env.POOLSHARK_CONFIG = path.join(stateDir, 'cell-poolshark.json');
	let credit;
	try { credit = creditSettings(env.CELL_POOL_CREDIT, env); } catch (e) { log(e.message); return 1; }
	writeState(env.POOLSHARK_CONFIG, `${JSON.stringify(poolConfig(machine || login.accounts ? onPath('cswap', env) : null, credit))}\n`);
	// The private list arrives as a command that prints it, or as salted hashes, which go to a file. Both leave the environment.
	const hashes = writeList(env.CELL_SPILLPROOF_HASHES, path.join(stateDir, 'spillproof', 'list')), command = env.CELL_SPILLPROOF_LIST_COMMAND?.trim();
	delete env.CELL_SPILLPROOF_HASHES;
	delete env.CELL_SPILLPROOF_LIST_COMMAND;

	const tools = toolList();
	// A Mac has its pinned copies already (mac-tools.mjs). npm and the check get a job's environment without the GitHub token. The clone
	// of Spillproof runs beside this process (start.sh); here the receiver only waits for its answer.
	const { GH_TOKEN, ...installEnv } = jobEnv(env);
	const [poolshark, spillproof] = machine ? [{}, await settleInstalled({ cli: env.SPILLPROOF_CLI, command, hashes, env: jobEnv(env), log })] : await Promise.all([
		installPoolshark({ root: path.join(stateDir, 'poolshark-release'), repo: env.CELL_POOLSHARK_REPO, major: tools.poolshark?.major, env: installEnv, log }),
		spillproofResult({ repo: env.CELL_SPILLPROOF_REPO }),
	]);
	// On a Linux cell the file is root's, so no job can change it.
	const screenSettings = machine ? path.join(stateDir, 'spillproof', 'screen.json') : path.join(ROOT, 'result.json');
	if (machine) writeState(screenSettings, JSON.stringify(spillproof));
	if (poolshark.bin) env.PATH = [poolshark.bin, env.PATH].filter(Boolean).join(path.delimiter);

	// Its `gh` comes first on PATH, for the checkouts and the jobs alike; with no lent token it is the real gh.
	const lender = createLender({ env, stateDir });
	if (lender?.bin) env.PATH = [lender.bin, env.PATH].filter(Boolean).join(path.delimiter);

	const config = {
		stateDir, scratch, ...limits,
		service: { repos: repoList(env) },
	};
	// The checkout's git runs the repository's own pre-push check, so it gets a job's environment, never the receiver's.
	const checkouts = createCheckouts({ root: scratch, stateDir, exec, screenSettings, pushes: pushRules(env.CELL_CONFIG_REPOS), env: jobEnv(env) });
	if (!retiring(path.join(stateDir, 'retiring')).length) await checkouts.sweep();

	const provider = keyProvider(env);
	let toolsOk = false; // a passing tool check is kept for the life of the process; the disk and the keys are read each time
	const preflight = async () => {
		const failed = toolsOk ? [] : await toolFailures({ tools, env, run: exec });
		toolsOk = !failed.length;
		const noLogin = !login.ok ? [`the Claude login failed: ${login.why}`] : machine ? (onPath('cswap', env) ? [] : ['no account switcher (cswap)']) : login.accounts ? [] : loginFailures({ env });
		return [...(poolshark.failed ?? []), ...(spillproof.failed ?? []), ...failed, ...noLogin, ...diskFailures({ dir: scratch, minMb: tools.minFreeDiskMb })];
	};
	// The optional start check (CELL_START_CHECK, docs/reference/start-check.md): asked at each job start, never by /health, so a failing
	// check refuses jobs and does not get the cell replaced. A pass is kept for 10 minutes.
	const jobPreflight = async () => {
		const started = await startCheck({ command: env.CELL_START_CHECK, machine: env.CELL_MACHINE || os.hostname(), version: spillproof.version ?? null, file: path.join(stateDir, 'start-checks.jsonl') });
		return started.ok ? preflight() : [started.reason];
	};
	const health = async () => [...await preflight(), ...await keyFailures({ provider })];

	// A Mac updates its copies itself; a Linux cell asks the root step that start.sh runs beside this process, and waits for its first ones.
	// A Mac takes new releases of its Pool Shark's major version by itself; a Linux cell took its version above, at its start.
	const swap = machine && env.POOLSHARK_CLI && env.CELL_POOLSHARK_REPO ? await createSwap({ stateDir, node: process.execPath, cli: env.POOLSHARK_CLI, repo: env.CELL_POOLSHARK_REPO, env: installEnv, shim: env.CELL_POOLSHARK_SHIM || null, log }) : null;
	const pins = receiverRepos({ text: env.CELL_CONFIG_REPOS, mac: machine, env: jobEnv(env), log });
	await pins?.start();

	const service = createService({ config, token: env.CELL_TOKEN, checkouts, keys: provider, env, cellVersion: cellVersion(), swap, poolshark: poolshark.version, spillproof: spillproof.version, health, preflight: jobPreflight, sheet: () => sheet({ config, env, vault: () => provider.readable() }), browserJob: browserJobOf(env), secrets: login.secrets, lender, pins, log });
	const port = Number(env.PORT ?? 8000);
	await new Promise((resolve, reject) => service.server.once('error', reject).listen(port, env.CELL_HOST || undefined, resolve));
	const keeper = await keepBrowserOf(env, log);
	swap?.start();
	log(`job service listening on ${port}${(swap?.version() ?? poolshark.version) ? `, Pool Shark ${swap?.version() ?? poolshark.version}` : ''}${spillproof.version ? `, Spillproof ${spillproof.version}` : ''}`);
	await handleStops({ service, machine });
	keeper?.stop();
	swap?.stop();
	pins?.stop();
	await service.close();
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exit(await main());
