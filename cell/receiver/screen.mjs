// The second step of a job's pre-push hook: the screen of a push to a public repository. GitHub's own page says, with no sign-in,
// whether the repository is public; a push to a public (or unknown) repository runs Spillproof's push mode on the commits the remote
// lacks, with the private list as salted hashes only (a file the receiver wrote at start from CELL_SPILLPROOF_HASHES; it holds no
// word). It fails closed: no scanner, no list or no answer refuses the push to a public or unknown repository.
// argv: <remote name> <remote url>; stdin: git's pre-push lines. Environment: SPILLPROOF_CLI, SPILLPROOF_LIST.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LIST_HEADER = '# spillproof wordlist v2';
export const repoOf = url => {
	const m = /^(?:https?:\/\/(?:[^@/]*@)?(?:www\.)?github\.com\/|ssh:\/\/(?:[^@/]*@)?github\.com\/|(?:[^@/:]+@)?github\.com:)\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(String(url ?? '').trim());
	return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
};
export async function visibility(repo, get = fetch) {
	try { const r = await get(`https://github.com/${repo}`, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(4000) }); return r.status === 200 ? 'public' : r.status === 404 ? 'private' : 'unknown'; } catch { return 'unknown'; }
}
// Returns { code, why }: 0 lets the push go.
export async function screen({ url, lines, env = process.env, ask = visibility, run = spawnSync, cwd = process.cwd() }) {
	if (!lines.split('\n').some(l => { const f = l.trim().split(/\s+/); return f.length === 4 && !/^0+$/.test(f[1]); })) return { code: 0 };
	const repo = repoOf(url);
	if (!repo) return { code: 1, why: 'the push goes somewhere other than GitHub' };
	if (await ask(repo) === 'private') return { code: 0 };
	const { SPILLPROOF_CLI: cli, SPILLPROOF_LIST: list } = env;
	if (!cli || !fs.existsSync(cli)) return { code: 1, why: 'Spillproof is not installed on this cell' };
	let head = ''; try { head = fs.readFileSync(list, 'utf8').split('\n', 1)[0]; } catch { /* no list */ }
	if (head.trim() !== LIST_HEADER) return { code: 1, why: 'the private hash list is missing on this cell' };
	const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|QUARANTINE_PATH)$/.test(k)));
	// Spillproof 0.2 refuses a push when the remote's main moved and this clone lacks it, so its commits are read first, into no branch.
	run('git', ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, 'HEAD'], { cwd, stdio: 'ignore', timeout: 60_000, env: { ...clean, GIT_TERMINAL_PROMPT: '0' } });
	const r = run(process.execPath, [cli, '--push', cwd, '--remote', '', '--url', url ?? ''], { input: lines, encoding: 'utf8', timeout: 180_000, maxBuffer: 1 << 26, env: { ...clean, SPILLPROOF_WORDLIST: list } });
	if (r.error || r.status === null) return { code: 1, why: 'Spillproof did not finish: push again' };
	return { code: r.status === 0 ? 0 : 1, why: r.status === 0 ? undefined : String(r.stderr ?? '').split('\n').filter(Boolean).slice(-3).join(' ') || 'Spillproof refused the push' };
}
// Writes the hash list the receiver was given (a variable) to a file only this user reads. Never logs it.
export function writeList(text, file) {
	if (!text) return false;
	fs.mkdirSync(file.replace(/\/[^/]*$/, ''), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, text.startsWith(LIST_HEADER) ? text : `${LIST_HEADER}\n${text}`, { mode: 0o600 });
	return true;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const lines = fs.readFileSync(0, 'utf8');
	const r = await screen({ url: process.argv[3], lines });
	if (r.code) process.stderr.write(`[cell] push refused: ${r.why}\n`);
	process.exit(r.code);
}
