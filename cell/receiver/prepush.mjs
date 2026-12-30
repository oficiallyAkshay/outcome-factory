// A job's pre-push hook. A push goes through only when every ref is a fast-forward (or a creation) of the job's own branch on the
// repository's own origin, then the screen of a public push passes (screen.mjs), then the repository's own check (worker/prepush.mjs,
// when it holds one) passes. It fails closed. It stops a job's accident, not a job that skips hooks: branch protection is the boundary.
// A configuration repository of the machine may also name what every job may push to it (`pushes`, config-repos.mjs): branches under a
// prefix, and new note files on main. That list comes from the receiver in an argument, never from a variable, which a job could set.
// argv: <branch> <origin url> <screen module> <hash list file> <screen settings file> [<pushes, as JSON>] <remote name> <remote url>; stdin: git's pre-push lines.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoOf } from './screen.mjs';

export const REPO_CHECK = 'worker/prepush.mjs';
// Said only when the guard and the screen passed and the repository's check refused: the commits are then safe to hand back.
export const REPO_CHECK_REFUSED = "push refused by the repository's own pre-push check";
const PROTECTED = new Set(['main', 'master']);
const ZERO = /^0+$/;

// One repository under two spellings of its address (https or ssh, any case) is the same one.
export const sameRepo = (a, b) => !!a && (a === b || (!!repoOf(a) && repoOf(a) === repoOf(b)));

/** Why a push to a configuration repository is refused, or null. changes(from, to): each change of each new commit, { status, mode, file }. */
export function checkListedPush(lines, { branches = [], notes = [] }, { isAncestor, changes }) {
	for (const line of lines) {
		const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
		if (!localSha || !remoteSha || ZERO.test(localSha) || localRef === '(delete)') return 'deleting a branch of a configuration repository is not allowed';
		if (branches.some(b => remoteRef.startsWith(`refs/heads/${b}`) && remoteRef.length > `refs/heads/${b}`.length)) continue;
		if (remoteRef !== 'refs/heads/main' || !notes.length) return `a job may not push ${remoteRef} of a configuration repository`;
		if (ZERO.test(remoteSha) || !isAncestor(remoteSha, localSha)) return 'a force push to main is not allowed';
		const isNote = ({ status, mode, file }) => status === 'A' && mode === '100644' && notes.some(d => file.startsWith(`${d}/`) && /^[^/]+\.md$/.test(file.slice(d.length + 1)));
		const made = changes(remoteSha, localSha);
		if (!made?.length || !made.every(isNote)) return 'a job may only add new note files to main of a configuration repository';
	}
	return null;
}

/** Why the push is refused, or null. */
export function checkPush(lines, { branch, url, originUrl, isAncestor }) {
	if (!branch) return 'no branch is allowed for this job';
	if (PROTECTED.has(branch)) return `pushing to ${branch} is not allowed`;
	if (!originUrl || url !== originUrl) return "the push goes somewhere other than the repository's origin";
	for (const line of lines) {
		const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
		if (remoteRef !== `refs/heads/${branch}`) return `only ${branch} may be pushed (got ${remoteRef ?? 'nothing'})`;
		if (!localSha || ZERO.test(localSha) || localRef === '(delete)') return `deleting ${branch} is not allowed`;
		if (!remoteSha || (!ZERO.test(remoteSha) && !isAncestor(remoteSha, localSha))) return `a force push to ${branch} is not allowed`;
	}
	return null;
}

// git sets these for a hook; a program that works in another repository must not inherit them.
const outsideHook = env => Object.fromEntries(Object.entries(env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|QUARANTINE_PATH)$/.test(k)));

async function main(argv) {
	const [branch, originUrl, screenModule, listFile, settingsFile] = argv, url = argv.at(-1);
	const refuse = why => { process.stderr.write(`[cell] ${why}\n`); return 1; };
	const input = fs.readFileSync(0, 'utf8');
	const git = args => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' });
	const lines = input.split('\n').filter(l => l.trim()), isAncestor = (a, b) => git(['merge-base', '--is-ancestor', a, b]).status === 0;
	let why = checkPush(lines, { branch, url, originUrl, isAncestor });
	const listed = why && argv.length > 7 && argv[5] ? JSON.parse(argv[5]).find(p => sameRepo(p.url, url)) : null;
	if (listed) {
		// -m: a merge commit shows what it brings from each side, so it cannot hide a change.
		const changes = (from, to) => {
			const r = git(['log', '--format=', '--raw', '-m', '-z', '--no-renames', '--no-abbrev', `${from}..${to}`]);
			if (r.status !== 0) return null;
			const parts = r.stdout.split('\0').map(p => p.replace(/^\n+/, '')).filter(Boolean), found = [];
			for (let i = 0; i < parts.length; i += 2) { const f = parts[i].split(' '); found.push({ mode: f[1], status: f[4], file: parts[i + 1] ?? '' }); }
			return found;
		};
		why = checkListedPush(lines, listed, { isAncestor, changes });
	}
	if (why) return refuse(`push refused: ${why}`);
	const { screen } = await import(pathToFileURL(screenModule).href);
	const env = { ...process.env, ...(listFile ? { SPILLPROOF_LIST: listFile } : {}) };
	// What the start of the cell settled. It comes from this file alone, never from a variable, which a job could set.
	let use = {};
	if (settingsFile) try { use = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return refuse('push refused: the settings of the screen could not be read'); }
	const seen = await screen({ url, lines: input, env, use: { ...use, list: listFile } });
	if (seen?.code !== 0) return refuse(`push refused: ${seen?.why ?? 'the screen gave no answer'}`);
	const top = git(['rev-parse', '--show-toplevel']);
	if (top.status !== 0) return refuse('push refused: the work tree could not be read');
	const root = top.stdout.trim();
	if (!fs.existsSync(path.join(root, REPO_CHECK))) return 0;
	const r = spawnSync(process.execPath, [REPO_CHECK], { cwd: root, env: outsideHook(env), encoding: 'utf8', timeout: 600_000, maxBuffer: 1 << 26 });
	if (r.status === 0) return 0;
	process.stderr.write(`${r.stdout ?? ''}${r.stderr ?? ''}`.slice(-4000));
	return refuse(REPO_CHECK_REFUSED);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(await main(process.argv.slice(2)).catch(() => { process.stderr.write('[cell] push refused: the check did not finish\n'); return 1; }));
}
