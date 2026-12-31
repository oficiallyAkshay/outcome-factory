// The tools of a cell on a Mac. The listed ones are the cell's own copies under <root>/tools/<name>/<version>, never the
// machine's: a folder appears there only after its check passed, so a failed install leaves what was there. node, git, gh and
// gcc are the machine's: a missing or older one is reported, never installed. Every program goes through `run`.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const OWN = ['rust', 'claudeCode', 'playwright', 'gitleaks', 'spillproof', 'poolshark'];
const DIR = { claudeCode: 'claude-code' };
const MINUTES = 60_000;

// The pins only a Mac reads; an installed version from before these names has each under its key, and `back` still reads it.
const MAC_PIN = { poolshark: 'macPoolshark', spillproof: 'macSpillproof' };
const pinOf = (list, key) => MAC_PIN[key] ? list[MAC_PIN[key]] ?? (list[key]?.commit ? list[key] : null) : list[key];
/** The listed tools as { key, name, version }. */
// A Mac's Pool Shark and Spillproof pin may name a major version instead of a commit: Pool Shark then follows its releases (mac-swap.mjs).
export const followsReleases = (list, key) => { const pin = pinOf(list, key); return !!pin && pin.commit === undefined && pin.major !== undefined; };
export const ownTools = list => OWN.filter(k => pinOf(list, k) && !(k === 'poolshark' && followsReleases(list, k)) && (k !== 'rust' || list.rustup?.darwin)).map(key => { const pin = pinOf(list, key); return { key, name: DIR[key] ?? key, version: String(pin.commit ?? pin.version ?? pin) }; });
const folder = (root, t) => path.join(root, 'tools', t.name, t.version);
export const installed = (root, t) => fs.existsSync(path.join(folder(root, t), '.ok'));

const must = async (run, cmd, args, opts = {}) => {
	const r = await run(cmd, args, { timeoutMs: 10 * MINUTES, ...opts });
	if (r.code !== 0) throw new Error(`${path.basename(cmd)} ${args[0] ?? ''} failed (exit ${r.code})`);
	return String(r.stdout ?? '');
};

function findFile(dir, name) {
	let entries = [];
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
	for (const e of entries) {
		const at = path.join(dir, e.name);
		if (e.isDirectory()) { const found = findFile(at, name); if (found) return found; } else if (e.name === name) return at;
	}
	return null;
}

const binOf = (dir, name) => {
	const bin = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).bin;
	return path.join(dir, typeof bin === 'string' ? bin : bin[name]);
};

/** Where each installed tool's program is: what goes on the service's PATH and into its variables. */
export function toolPaths(root, list) {
	const out = {};
	for (const t of ownTools(list)) {
		if (!installed(root, t)) continue;
		const dir = folder(root, t);
		if (t.key === 'claudeCode') out.claude = path.join(dir, 'node_modules', '.bin', 'claude');
		if (t.key === 'rust') Object.assign(out, { rustup: path.join(dir, 'rustup'), rustBin: path.dirname(findFile(path.join(dir, 'rustup', 'toolchains'), 'cargo') ?? dir) });
		if (t.key === 'gitleaks') out.gitleaks = path.join(dir, 'gitleaks');
		if (t.key === 'poolshark') out.poolshark = binOf(dir, 'poolshark');
		if (t.key === 'spillproof') out.spillproof = binOf(dir, 'spillproof');
		if (t.key === 'playwright') { out.browsers = path.join(dir, 'browsers'); out.chromium = findFile(out.browsers, 'chrome-headless-shell'); }
	}
	return out;
}

async function build(t, dir, { root, list, run, env, node, arch, toolRepos }) {
	const own = { ...env, npm_config_cache: path.join(root, 'tools', '.npm-cache') };
	const npm = spec => must(run, 'npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', spec], { env: own });
	const version = async (cmd, args, e = own) => {
		const got = (await must(run, cmd, [...args, '--version'], { env: e, timeoutMs: MINUTES })).match(/\d+\.\d+\.\d+/)?.[0];
		if (got !== t.version) throw new Error(`it is ${got ?? 'unknown'}, the list says ${t.version}`);
	};
	if (t.key === 'claudeCode') {
		await npm(`@anthropic-ai/claude-code@${t.version}`);
		await version(path.join(dir, 'node_modules', '.bin', 'claude'), [], { ...own, DISABLE_AUTOUPDATER: '1' });
	} else if (t.key === 'playwright') {
		await npm(`playwright-core@${t.version}`);
		const cli = path.join(dir, 'node_modules', '.bin', 'playwright-core');
		const e = { ...own, PLAYWRIGHT_BROWSERS_PATH: path.join(dir, 'browsers') };
		await version(cli, [], e);
		await must(run, cli, ['install', 'chromium-headless-shell'], { env: e });
		const shell = findFile(e.PLAYWRIGHT_BROWSERS_PATH, 'chrome-headless-shell');
		if (!shell) throw new Error('the headless browser is not there');
		await must(run, shell, ['--version'], { env: e, timeoutMs: MINUTES });
	} else if (t.key === 'rust') {
		const file = path.join(dir, 'rustup-init'), triple = { arm64: 'aarch64', x64: 'x86_64' }[arch];
		const e = { ...own, RUSTUP_HOME: path.join(dir, 'rustup'), CARGO_HOME: path.join(dir, 'cargo'), RUSTUP_INIT_SKIP_PATH_CHECK: 'yes' };
		await must(run, 'curl', ['-fsSL', '-o', file, `https://static.rust-lang.org/rustup/archive/${list.rustup.version}/${triple}-apple-darwin/rustup-init`], { env: own });
		if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== list.rustup.darwin[arch]) throw new Error('the download does not match its sha256');
		fs.chmodSync(file, 0o700);
		await must(run, file, ['-y', '--no-modify-path', '--profile', 'minimal', '--default-toolchain', t.version, '-c', 'clippy', '-c', 'rustfmt'], { env: e });
		fs.rmSync(file);
		const cargo = findFile(path.join(dir, 'rustup', 'toolchains'), 'cargo');
		if (!cargo) throw new Error('cargo is not there');
		await version(cargo, [], e);
	} else if (t.key === 'gitleaks') {
		const want = list.gitleaks.darwin?.[arch];
		if (!want) throw new Error(`the list has no sha256 for darwin ${arch}`);
		const file = path.join(dir, 'gitleaks.tar.gz');
		await must(run, 'curl', ['-fsSL', '-o', file, `https://github.com/gitleaks/gitleaks/releases/download/v${t.version}/gitleaks_${t.version}_darwin_${arch}.tar.gz`], { env: own });
		if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== want) throw new Error('the download does not match its sha256');
		await must(run, 'tar', ['-xzf', file, '-C', dir, 'gitleaks'], { env: own });
		fs.rmSync(file);
		await version(path.join(dir, 'gitleaks'), []);
	} else {
		const repo = toolRepos?.[t.key];
		if (!repo) throw new Error(`the settings name no toolRepos.${t.key}`);
		await must(run, 'git', ['init', '-q', dir], { env: own });
		await must(run, 'git', ['-C', dir, 'fetch', '-q', '--depth', '1', `https://github.com/${repo}.git`, t.version], { env: own });
		await must(run, 'git', ['-C', dir, 'checkout', '-q', '--detach', 'FETCH_HEAD'], { env: own });
		if ((await must(run, 'git', ['-C', dir, 'rev-parse', 'HEAD'], { env: own })).trim() !== t.version) throw new Error('the checkout is not the listed commit');
		await must(run, node, [binOf(dir, t.key), t.key === 'spillproof' ? '--help' : '--version'], { env: own, timeoutMs: MINUTES }); // spillproof has no --version
	}
}

/** Installs what the list names and root lacks. Returns what failed; a failed tool leaves no folder. */
export async function ensureTools(opts) {
	const { root, list } = opts;
	const failed = [];
	for (const t of ownTools(list)) {
		if (installed(root, t)) continue;
		// Built in its final place (a program may record its own path); .ok is written last.
		const dir = folder(root, t);
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true });
		try {
			await build(t, dir, opts);
			fs.writeFileSync(path.join(dir, '.ok'), '');
		} catch (e) {
			fs.rmSync(dir, { recursive: true, force: true });
			failed.push(`${t.name} ${t.version}: ${e.message}`);
		}
	}
	return failed;
}

const older = (got, want) => {
	const a = got.split('.').map(Number), b = String(want).split('.').map(Number);
	for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) < b[i];
	return false;
};

/** What the machine lacks. git and gcc are asked for only with the command line tools present: their stubs open an installer. */
export async function machineReport({ list, run, env }) {
	const out = [];
	const ask = async (cmd, args) => run(cmd, args, { env, timeoutMs: 15_000 });
	const developer = (await ask('xcode-select', ['-p'])).code === 0;
	if (!developer) out.push('git and gcc: the command line tools are not installed');
	for (const [cmd, want] of [['node', list.node], ...(ownTools(list).some(t => t.key === 'rust') ? [] : [['cargo', list.rust], ['rustfmt']]), ['gh'], ['cswap'], ...(developer ? [['git'], ['gcc']] : [])]) {
		const r = await ask(cmd, ['--version']);
		const got = String(r.stdout ?? '').match(/\d+\.\d+(?:\.\d+)?/)?.[0];
		if (r.code !== 0) out.push(`${cmd} is missing`);
		else if (want && got && older(got, want)) out.push(`${cmd} is ${got}, the list says ${want}`);
	}
	return out;
}
