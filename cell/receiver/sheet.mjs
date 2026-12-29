// What this cell can host, in the fields the engine reads (its checkSheet). cell/ is copied alone into the image, so nothing here
// comes from the engine's source.
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REMOTE_MAX_TIMEOUT_MINUTES, repoList } from './lib.mjs';

const APP = '/Applications/Outcome Factory.app/Contents/Info.plist';
const WAIT_MS = 3000;
// The engine answers its cell list in up to a few seconds while it starts runs; a wait of 3 seconds read a busy engine as no engine.
export const ENGINE_WAIT_MS = 15_000;
const NAMES = { browser: 'signed-in-browser', board: 'board-data', engine: 'engine', app: 'desktop-app', long: 'long-run' }; // the names `lacks` uses (src/places.json, sheet)

const fetchOk = async (url, headers, text, waitMs = WAIT_MS) => {
	const r = await fetch(url, { headers, signal: AbortSignal.timeout(waitMs) });
	if (!r.ok) throw new Error(`answered ${r.status}`);
	return text ? (await r.text()).includes(text) : true;
};
const pmset = () => new Promise(res => execFile('pmset', ['-g'], { timeout: WAIT_MS }, (e, out) => res(e ? '' : String(out))));

// The state folder of the worker browser on this Mac: the folder of the board's database, where the engine's browser code writes its lines.
export const browserStateDir = env => join(env.CELL_BOARD_DIR || join(env.HOME || homedir(), '.outcome-factory', 'board'), 'state');

// The checks of the cell guide's "Set up a Mac with the five things", each one a question: true, or the reason it is false.
// The same commands the guide names: the browser (Chrome for Testing is there, the last import worked with no prompt, the last check passed), the board database file, the engine's /api/cells, the app's
// Info.plist, and sleep disabled. `deps` stands for the machine in a test.
export async function macChecks({ env = process.env, deps = {} } = {}) {
	// The browser code is the engine's: a Mac names its file in CELL_BROWSER_MODULE (cell/mac.mjs); the image of a Railway cell holds none of it.
	const d = { ready: async o => { if (!env.CELL_BROWSER) return { ok: false, why: 'no browser is set in the settings of this Mac' }; if (!env.CELL_BROWSER_MODULE) return { ok: false, why: 'this machine has no worker browser code' }; return (await import(pathToFileURL(env.CELL_BROWSER_MODULE).href)).browserReady(o); }, fetchOk, pmset, readable: p => { accessSync(p, constants.R_OK); return true; }, exists: existsSync, ...deps };
	const board = join(env.CELL_BOARD_DIR || join(env.HOME || homedir(), '.outcome-factory', 'board'), 'state', 'work.db');
	const run = {
		browser: async () => { const r = await d.ready({ stateDir: browserStateDir(env), env }); if (!r.ok) throw new Error(r.why); },
		board: async () => { d.readable(board); },
		engine: async () => {
			if (!env.CELL_ENGINE_ADDRESS) throw new Error('no engine address is set');
			if (!await d.fetchOk(`${env.CELL_ENGINE_ADDRESS}/api/cells`, env.CELL_ENGINE_TOKEN ? { Authorization: `Bearer ${env.CELL_ENGINE_TOKEN}` } : {}, 'keptHere', ENGINE_WAIT_MS)) throw new Error('the answer has no keptHere');
		},
		app: async () => { if (!d.exists(APP)) throw new Error('Outcome Factory.app is not in /Applications'); },
		long: async () => { if (!/SleepDisabled\s+1/.test(await d.pmset())) throw new Error('sleep is not disabled'); },
	};
	const out = {};
	await Promise.all(Object.entries(run).map(async ([k, f]) => { try { await f(); out[k] = null; } catch (e) { out[k] = String(e?.message || e).slice(0, 200).replace(/\s+/g, ' '); } }));
	return out;
}

// The version of the cell files this receiver runs from (../VERSION): a Mac's service sets no CELL_VERSION, and a sheet that said `dev`
// there was read as stale for ever, whatever version was installed. `dev` only when the file is not there.
export const ownVersion = (root = new URL('..', import.meta.url)) => { try { return readFileSync(new URL('VERSION', root), 'utf8').trim() || 'dev'; } catch { return 'dev'; } };

const buildName = v => (v === 'dev' ? 'dev' : `cell-${v}`);
// vault: asks the key provider whether the cell reads a vault (./keys.mjs readable): true when it is set to read one and a read works or
// last worked. Never a flag of the owner.
export async function sheet({ config, env = process.env, platform = process.platform, deps, vault = async () => false, skills = null } = {}) {
	// CELL_SHEET: what this machine has beside that, set by its owner (on a cell a signed-in browser or the board).
	const own = JSON.parse(env.CELL_SHEET || '{}');
	const repos = Object.keys(config?.service?.repos ?? repoList(env)).sort();
	const mac = platform === 'darwin';
	const flags = Object.fromEntries(['browser', 'board'].filter(k => typeof own[k] === 'boolean').map(k => [k, own[k]]));
	let checked = {};
	if (mac) {
		const c = await macChecks({ env, deps });
		const lacks = Object.fromEntries(Object.entries(c).filter(([, why]) => why).map(([k, why]) => [NAMES[k], why]));
		checked = { browser: !c.browser, board: !c.board, engine: !c.engine, app: !c.app, minutes: c.long ? REMOTE_MAX_TIMEOUT_MINUTES : Number.isInteger(own.minutes) && own.minutes > 0 ? own.minutes : null, lacks };
		delete flags.browser; delete flags.board; // checks, never flags
	}
	return {
		os: mac ? 'mac' : 'linux',
		...(repos.length ? { repos } : {}), // no list: it takes any address its GitHub token can read
		minutes: REMOTE_MAX_TIMEOUT_MINUTES,
		browser: Boolean(env.CHROME), // a signed-in browser, not the headless one of the image
		board: false,
		rewrite: false, // the pre-push hook refuses every force push
		vault: await Promise.resolve().then(vault).then(v => v === true, () => false),
		...flags,
		...checked,
		// A Linux cell says what it lacks: no skills (a clone that failed, or none set) keeps every design step from it.
		...(!mac && skills ? { lacks: skills.failed?.length ? { skills: skills.failed.join('; ').slice(0, 200) } : {} } : {}),
		build: String(env.RAILWAY_GIT_COMMIT_SHA || buildName(env.CELL_VERSION || ownVersion())),
	};
}
