// What a cell checks at start and before each ticket. A cell that fails is replaced, never repaired: /health answers 503 with the
// reasons, and the engine's cell pass stops it. Nothing here prints a key.
import fs from 'node:fs';
import { exec } from './lib.mjs';

export const cellVersion = (root = new URL('..', import.meta.url)) => Number(fs.readFileSync(new URL('VERSION', root), 'utf8').trim());
export const toolList = (root = new URL('..', import.meta.url)) => JSON.parse(fs.readFileSync(new URL('tools.json', root), 'utf8'));

const first = text => String(text).match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null;

const atLeast = (got, want) => {
	const a = String(got ?? '').split('.').map(Number), b = String(want).split('.').map(Number);
	for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return true;
};

// Each tool runs `--version` once; the version found must start with the one listed. A tool with no listed version only has to run.
export async function toolFailures({ tools = toolList(), env = process.env, run = exec, platform = process.platform } = {}) {
	// On a Mac node and Rust are the machine's own: newer is fine.
	const least = platform === 'darwin' ? ['node', 'cargo'] : [];
	const want = [['git', ['--version'], null], ['gh', ['--version'], null], ['node', ['--version'], tools.node], ['claude', ['--version'], tools.claudeCode],
		['cargo', ['--version'], tools.rust], ['rustfmt', ['--version'], null], ['gcc', ['--version'], null], ['chromium', ['--version'], null]];
	const failed = [];
	for (const [cmd, args, ver] of want) {
		const r = await run(cmd, args, { env, timeoutMs: 15_000 });
		if (r.code !== 0) { failed.push(`${cmd} does not run`); continue; }
		const got = first(r.stdout);
		if (ver && !(least.includes(cmd) ? atLeast(got, ver) : (got ?? '').startsWith(String(ver)))) failed.push(`${cmd} is ${got ?? 'unknown'}, the list says ${ver}`);
	}
	return failed;
}

// The Claude login: a token in the variables, or a login file the program reads. Only its presence is checked, never its value.
export const loginFailures = ({ env = process.env, home = env.HOME ?? '/home/node', exists = fs.existsSync } = {}) =>
	env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || exists(`${home}/.claude/.credentials.json`) ? [] : ['no Claude login'];

export const keyFailures = async ({ provider, required = [] }) => {
	if (!(await provider.ping())) return [`the key store (${provider.kind}) is not reached`];
	if (!required.length) return [];
	const got = await provider.load(required).catch(() => null);
	return got === null ? [`the key store (${provider.kind}) could not be read`] : required.filter(n => !(n in got)).map(n => `key ${n} is missing`);
};

export const diskFailures = ({ dir, minMb, statfs = fs.statfsSync } = {}) => {
	try { const s = statfs(dir); const free = (s.bavail * s.bsize) / 1048576; return free < minMb ? [`disk has ${Math.round(free)} MB free, the list needs ${minMb}`] : []; } catch { return ['disk cannot be read']; }
};

export const allFailures = async ({ provider, required, dir, tools = toolList(), env = process.env, run = exec }) =>
	[...await toolFailures({ tools, env, run }), ...loginFailures({ env }), ...await keyFailures({ provider, required }), ...diskFailures({ dir, minMb: tools.minFreeDiskMb })];
