// Spillproof, the leak check, at the start of a Linux cell: a git clone of its latest published release of the major version in
// tools.json, else of the one before it. ./start.sh runs this file as root, beside the receiver and with none of its variables, so the
// clone is root's and a job can read it but not change it. The code of the release itself runs as the cell's user, never as root.
// The answer is <root>/result.json, which the receiver waits for before it opens its port.
import { spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolList } from './checks.mjs';
import { exec } from './lib.mjs';
import { installRelease } from './releases.mjs';
import { LIST_HEADER, screen } from './screen.mjs';

export const ROOT = '/opt/spillproof'; // the image's SPILLPROOF_CLI and ~/.spillproof/scanner name <ROOT>/current
const CELL_USER = { uid: 1000, gid: 1000 }; // `node` in the image
const CLONE_MS = 60_000;
const CHECK_MS = 30_000;
export const WAIT_MS = 300_000;

const ADDRESS = 'https://github.com/example/spillproof-check.git';
const BRANCH = 'refs/heads/check';
const letters = n => Array.from(randomBytes(n), b => 'abcdefghijklmnopqrstuvwxyz'[b % 26]).join('');

/**
 * Proves that the scanner stops a leak, by the push screen itself (screen.mjs) on a made-up repository whose GitHub address git maps to
 * a local folder: a clean change passes, a made-up secret and a made-up word of a private list are refused. Throws the reason when
 * not. as: { uid, gid } for the programs it starts.
 */
export async function checkScanner({ cli, env = process.env, as = {}, run = spawnSync }) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'spillproof-check-'));
	try {
		const own = name => { const dir = path.join(base, name); fs.mkdirSync(dir, { mode: 0o700 }); if (as.uid !== undefined) fs.chownSync(dir, as.uid, as.gid); return dir; };
		fs.chmodSync(base, 0o755);
		const work = own('work'), remote = own('remote'), home = own('home'), list = path.join(base, 'list');
		const word = letters(16), salt = randomBytes(16).toString('hex');
		fs.writeFileSync(list, `${LIST_HEADER}\nsalt=${salt}\ncount=1\n${createHash('sha256').update(`${salt}\0${word}`).digest('hex')}\n`, { mode: 0o644 });
		const who = ['Outcome Factory', 'noreply@outcome-factory.invalid'];
		const childEnv = {
			PATH: env.PATH, HOME: home, TMPDIR: home, SPILLPROOF_CLI: cli, SPILLPROOF_LIST: list, SPILLPROOF_HOME: home, SPILLPROOF_NO_ACTIVITY: '1',
			GIT_AUTHOR_NAME: who[0], GIT_AUTHOR_EMAIL: who[1], GIT_COMMITTER_NAME: who[0], GIT_COMMITTER_EMAIL: who[1], GIT_CONFIG_NOSYSTEM: '1',
			GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`, GIT_CONFIG_VALUE_0: ADDRESS,
		};
		const start = (cmd, args, options) => run(cmd, args, { ...options, ...as, timeout: CHECK_MS, killSignal: 'SIGKILL' });
		const git = (args, input) => {
			const r = start('git', ['-C', work, ...args], { env: childEnv, input, encoding: 'utf8' });
			if (r.status !== 0) throw new Error(`the check could not make its repository (git ${args[0]})`);
			return r.stdout.trim();
		};
		git(['init', '-q', '-b', 'main']);
		const commit = (text, parent) => git(['commit-tree', git(['mktree'], `100644 blob ${git(['hash-object', '-w', '--stdin'], text)}\tnotes.txt\n`), ...(parent ? ['-p', parent] : []), '-m', 'Change the notes']);
		const main = commit('First line\n');
		git(['update-ref', 'refs/heads/main', main]);
		git(['clone', '-q', '--bare', work, remote]);
		const push = line => screen({ url: ADDRESS, lines: `${BRANCH} ${commit(`First line\n${line}\n`, main)} ${BRANCH} ${'0'.repeat(40)}\n`, env: childEnv, ask: async () => 'public', run: start, cwd: work });
		const clean = await push('Second line');
		if (clean.code !== 0) throw new Error(`it refuses a clean change: ${clean.why}`);
		// A refusal counts only when it reports a finding (`<rule> x<count>`): a scanner that fails has stopped nothing.
		for (const [what, line] of [['a planted secret', `token = "${'ghp'}_${randomBytes(18).toString('hex')}"`], ['a planted word of the private list', `Ask ${word} first`]]) {
			const r = await push(line);
			if (r.code === 0) throw new Error(`it lets ${what} pass`);
			if (!/refused: [\w:-]+ x[1-9]/.test(r.why)) throw new Error(`it does not find ${what}: ${r.why}`);
		}
	} finally { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

async function install({ version, dir, repo, root, env, as, run, check, urlFor }) {
	const git = (args, timeoutMs) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs });
	fs.mkdirSync(root, { recursive: true, mode: 0o755 });
	const cloned = await git(['clone', '--quiet', '--depth', '1', '--branch', `v${version}`, urlFor(repo), dir], CLONE_MS);
	if (cloned.code !== 0) throw new Error(cloned.timedOut ? 'git clone hit the time limit' : `git clone failed (exit ${cloned.code})`);
	// --branch also takes a branch of that name: only the tag counts.
	const tag = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/tags/v${version}^{commit}`], CHECK_MS);
	const head = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD'], CHECK_MS);
	if (tag.code !== 0 || head.code !== 0 || tag.stdout !== head.stdout) throw new Error('the clone is not at the release tag');
	await check({ cli: path.join(dir, 'bin', 'spillproof.mjs'), env, as });
	fs.symlinkSync(version, path.join(root, 'current'));
	return { version };
}

/** Clones Spillproof under `root`, which is emptied first. Resolves with { version } or { failed: [reason] }. env: no secret. */
export const installSpillproof = ({ root, repo, env, as, run = exec, check = checkScanner, urlFor = r => `https://github.com/${r}.git`, ...rest }) => installRelease({
	...rest, root, repo, name: 'Spillproof', setting: 'CELL_SPILLPROOF_REPO', did: 'cloned and checked',
	install: ({ version, dir }) => install({ version, dir, repo, root, env, as, run, check, urlFor }),
});

/** What the root step wrote, as installSpillproof gives it; a step that gives no answer in time has failed. With no `repo` there is no step to wait for. */
export async function spillproofResult({ repo, root = ROOT, waitMs = WAIT_MS, pollMs = 100 } = {}) {
	if (!repo) return { failed: ['Spillproof could not be cloned: CELL_SPILLPROOF_REPO names no repository'] };
	for (const end = Date.now() + waitMs; ;) {
		try { return JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8')); } catch { /* not yet */ }
		if (Date.now() >= end) return { failed: [`Spillproof could not be cloned: no answer in ${waitMs / 1000} s`] };
		await new Promise(resolve => setTimeout(resolve, pollMs));
	}
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.umask(0o022);
	const result = await installSpillproof({ root: ROOT, repo: process.env.CELL_SPILLPROOF_REPO, major: toolList().spillproof?.major, env: process.env, as: CELL_USER, log: text => process.stderr.write(`[cell] ${text}\n`) });
	const file = path.join(ROOT, 'result.json');
	fs.mkdirSync(ROOT, { recursive: true });
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(result));
	fs.renameSync(`${file}.tmp`, file);
}
