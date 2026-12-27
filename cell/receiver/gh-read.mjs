// The `gh` of a job on a cell that lends (gh-lend.mjs). A read goes with the lent token of CELL_GH_TOKEN_FILE; every other call, and
// a read the lent token does not get, runs as it was typed, with GH_TOKEN. What counts as a read is a short list: a call that is not
// surely one goes with GH_TOKEN. argv: the real gh, then what was typed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// The options of `gh api` that leave a call a read, and whether each takes the next word.
const API_FLAGS = new Map([['-q', true], ['--jq', true], ['-t', true], ['--template', true], ['-H', true], ['--header', true], ['-p', true], ['--preview', true], ['--cache', true],
	['--paginate', false], ['--slurp', false], ['-i', false], ['--include', false], ['--silent', false]]);
const FIELD_FLAGS = ['-f', '-F', '--field', '--raw-field'];
// An answer that depends on who asks must come from GH_TOKEN.
const WHO = /@me|viewer/i;

function apiRead(args) {
	let route = null, method = null;
	const fields = [];
	for (let i = 0; i < args.length; i++) {
		const eq = /^(--[\w-]+)=([^]*)$/.exec(args[i]);
		const flag = eq ? eq[1] : args[i], value = () => (eq ? eq[2] : args[++i] ?? '');
		if (!flag.startsWith('-')) { if (route !== null) return false; route = flag; }
		else if (flag === '-X' || flag === '--method') method = value().toUpperCase();
		else if (FIELD_FLAGS.includes(flag)) fields.push(value());
		else if (!API_FLAGS.has(flag)) return false;
		else if (API_FLAGS.get(flag)) value();
	}
	if (fields.some(f => /^[^=]*=@/.test(f))) return false; // read from a file or from stdin
	if (route === 'graphql') {
		const query = fields.find(f => f.startsWith('query='))?.slice(6).trim();
		return method === null && !!query && /^(query\b|\{)/.test(query) && !/\bmutation\b/i.test(query) && !fields.some(f => WHO.test(f));
	}
	if (!/^\/?repos\//.test(route ?? '')) return false;
	return method === 'GET' || method === 'HEAD' || (method === null && !fields.length);
}

export function isRead(args) {
	const [top, sub] = args;
	if (top === 'api') return apiRead(args.slice(1));
	const reads = { pr: ['view', 'list', 'checks', 'diff'], run: ['view', 'list'] }[top];
	return !!reads?.includes(sub) && !args.some(a => WHO.test(a) || a === '--web' || a === '-w' || a === '--watch');
}

/** Runs one call of `gh`; returns its exit code. */
export function ghRead(real, args, { env = process.env, run = spawnSync, out = process.stdout, err = process.stderr } = {}) {
	const asTyped = () => run(real, args, { env, stdio: 'inherit' }).status ?? 1;
	let token = '';
	try { token = fs.readFileSync(env.CELL_GH_TOKEN_FILE, 'utf8').trim(); } catch { /* none now */ }
	if (!token || env.GH_HOST || !isRead(args)) return asTyped();
	const { GITHUB_TOKEN, ...rest } = env;
	const r = run(real, args, { env: { ...rest, GH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
	const said = String(r.stderr);
	// Exit codes that are GitHub's answer and no refusal: `gh pr checks` exits 1 when a check failed and 8 when one still runs, and a
	// branch with no pull request or no checks exits 1. The own token gets the same answer, so a second call only spends its limit.
	const none = args[0] === 'pr' && /^no (?:pull requests found for|open pull requests found for|checks reported on) /m.test(said);
	const checks = args[1] === 'checks' && [1, 8].includes(r.status) && !/rate limit|HTTP [0-9]{3}|not accessible|Not Found|Could not resolve|credentials|authentication/i.test(said);
	// A failure on the machine itself, before any request: no branch, no git repository. GitHub was never asked and the own token
	// fails the same way, so it is neither a fallback nor sent again.
	const local = !r.error && r.status !== 0 && /^(?:could not determine current branch|fatal: not a git repository|not a git repository)/m.test(said);
	const answered = !r.error && (r.status === 0 || none || checks);
	if (local) { err.write(r.stderr); return r.status; }
	const note = word => { try { if (env.CELL_GH_READS) fs.appendFileSync(env.CELL_GH_READS, `${word}\n`); } catch { /* the call matters more */ } };
	note(answered ? 'lent' : `fallback ${args.slice(0, 2).join(' ')}: ${said.trim().split('\n')[0].slice(0, 120) || `exit ${r.status}`}`);
	if (!answered) return asTyped();
	out.write(r.stdout);
	err.write(r.stderr);
	return r.status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = ghRead(process.argv[2], process.argv.slice(3));
