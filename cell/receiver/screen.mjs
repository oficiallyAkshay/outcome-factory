// The second step of a job's pre-push hook: the screen of a push to a public repository. GitHub's own page says, with no sign-in,
// whether the repository is public; a push to a public (or unknown) repository runs Spillproof's push mode on the commits the remote
// lacks. The private list reaches Spillproof in one of two ways, which the start of the cell settles (spillproof.mjs): 'command', a
// command that prints the words, which Spillproof keeps in memory, or 'hashes', a file of salted hashes the receiver wrote. It fails
// closed: no scanner, no list, an empty list or no answer refuses the push to a public or unknown repository.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Spillproof's own settings, none: else it reads a file a job can write, which may name another command.
const NO_SETTINGS = fileURLToPath(new URL('./spillproof-settings.json', import.meta.url));
const LIST_MS = 20_000;
// What the programs of the screen get of a job's environment. The PATH and the home folder are the cell's own, so a job's variables
// name neither another program nor another command.
const PASSED = /^(USER|LOGNAME|LANG|LC_ALL|TMPDIR|GH_TOKEN|SPILLPROOF_HOME|SPILLPROOF_NO_ACTIVITY|GIT_CONFIG_(COUNT|NOSYSTEM|KEY_\d+|VALUE_\d+))$/;
export const screenEnv = (env, { path, home }) => ({ ...Object.fromEntries(Object.entries(env).filter(([k]) => PASSED.test(k))), PATH: path, HOME: home, GIT_TERMINAL_PROMPT: '0' });

/** Runs the command that prints the private list: { entries } (how many) or { why }. No word and no part of the command leaves here. */
export function readList(command, { env, run = spawnSync, cwd, timeoutMs = LIST_MS }) {
	const r = run('/bin/sh', ['-c', command], { env, cwd, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] });
	if (r.error?.code === 'ETIMEDOUT') return { why: `gave no answer in ${timeoutMs / 1000} s` };
	if (r.error || r.status !== 0) return { why: 'failed' };
	const entries = r.stdout.split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).length;
	return entries ? { entries } : { why: 'gave an empty list' };
}

export const LIST_HEADER = '# spillproof wordlist v2';
export const repoOf = url => {
	const m = /^(?:https?:\/\/(?:[^@/]*@)?(?:www\.)?github\.com\/|ssh:\/\/(?:[^@/]*@)?github\.com\/|(?:[^@/:]+@)?github\.com:)\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(String(url ?? '').trim());
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
};
export async function visibility(repo, get = fetch) {
	try { const r = await get(`https://github.com/${repo}`, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(4000) }); return r.status === 200 ? 'public' : r.status === 404 ? 'private' : 'unknown'; } catch { return 'unknown'; }
}
// Returns { code, why }: 0 lets the push go. use: what the start settled, { cli, kind, command, path, home }, and `list`, the hash list file.
export async function screen({ url, lines, use = {}, listMs, env = process.env, ask = visibility, run = spawnSync, cwd = process.cwd() }) {
	if (!lines.split('\n').some(l => { const f = l.trim().split(/\s+/); return f.length === 4 && !/^0+$/.test(f[1]); })) return { code: 0 };
	const repo = repoOf(url);
	if (!repo) return { code: 1, why: 'the push goes somewhere other than GitHub' };
	if (await ask(repo) === 'private') return { code: 0 };
	const { cli, kind, command, list } = use;
	if (!cli || !fs.existsSync(cli)) return { code: 1, why: 'Spillproof is not installed on this cell' };
	const clean = screenEnv(env, use);
	let given;
	if (kind === 'command') {
		// Spillproof runs the command again: this run gives a plain reason, and does not rest on how a release takes a command that fails.
		const { why } = command ? readList(command, { env: clean, run, cwd, timeoutMs: listMs }) : { why: 'is missing on this cell' };
		if (why) return { code: 1, why: `the command for the private list ${why}` };
		given = { SPILLPROOF_PRIVATE_LIST_COMMAND: command };
	} else {
		let head = ''; try { head = fs.readFileSync(list, 'utf8').split('\n', 1)[0]; } catch { /* no list */ }
		if (head.trim() !== LIST_HEADER) return { code: 1, why: 'the private hash list is missing on this cell' };
		given = { SPILLPROOF_WORDLIST: list };
	}
	// Spillproof 0.2 refuses a push when the remote's main moved and this clone lacks it, so its commits are read first, into no branch.
	run('git', ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, 'HEAD'], { cwd, stdio: 'ignore', timeout: 60_000, env: clean });
	const r = run(process.execPath, [cli, '--push', cwd, '--remote', '', '--url', url ?? ''], { input: lines, encoding: 'utf8', timeout: 180_000, maxBuffer: 1 << 26, env: { ...clean, ...given, SPILLPROOF_CONFIG: NO_SETTINGS } });
	if (r.error || r.status === null) return { code: 1, why: 'Spillproof did not finish: push again' };
	if (r.status === 0) return { code: 0 };
	const said = command ? String(r.stderr ?? '').replaceAll(command, '[the command]') : String(r.stderr ?? '');
	return { code: 1, why: said.split('\n').filter(Boolean).slice(-3).join(' ') || 'Spillproof refused the push' };
}
// Writes the hash list the receiver was given (a variable) to a file only this user reads. Never logs it.
export function writeList(text, file) {
	if (!text) return false;
	fs.mkdirSync(file.replace(/\/[^/]*$/, ''), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, text.startsWith(LIST_HEADER) ? text : `${LIST_HEADER}\n${text}`, { mode: 0o600 });
	return true;
}
