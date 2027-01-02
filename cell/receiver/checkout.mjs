// The checkouts of a cell. A cell starts with no clones: a repository's bare clone is made on the first job that gives its address
// (owner/name). Clones, locks and build folders go by the whole address, never by a short name. Each
// job works in a fresh detached worktree of its branch, under a pre-push hook (prepush.mjs) it cannot lose by accident. Credentials
// come from git's own credential helper: no token is ever in a URL or an argument.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec as run, stateFolder, validAddress, JOB_ID_RE } from './lib.mjs';
import { writeGuards } from './outgoing.mjs';
import { REPO_CHECK_REFUSED } from './prepush.mjs';

const PREPUSH = fileURLToPath(new URL('./prepush.mjs', import.meta.url));
const OUT_GUARD = fileURLToPath(new URL('./out-guard.mjs', import.meta.url));
const PRECOMMIT = fileURLToPath(new URL('./precommit.mjs', import.meta.url));
const SCREEN = fileURLToPath(new URL('./screen.mjs', import.meta.url));
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
// What git says when GitHub does not let the token read a repository. GitHub gives the same answer for one that does not exist.
const NOT_READABLE_RE = /repository not found|repository '[^']*' not found|could not read Username|authentication failed|returned error: 40[13]/i;
const PROTECTED = new Set(['main', 'master']);
export const WIP_SUBJECT = 'wip: edits the stopped job had not committed';
export const PATCH_MAX = 256 * 1024;

const OWNER_FILE = 'owner.pid';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;
const tail = text => String(text ?? '').replace(/\/\/[^/\s@]+@/g, '//').split('\n').map(l => l.trim()).filter(Boolean).slice(-4).join(' ').slice(-400);

export function createCheckouts({ root, env = process.env, exec = run, stateDir = root, screen = SCREEN, screenSettings = '', pushes = [], urlFor = address => `https://github.com/${address}.git`, timeoutMs = 600_000 }) {
	// Not `clones`, where an older cell kept its clones by short name.
	const clones = path.join(root, 'clones-by-address');
	const trees = path.join(root, 'worktrees');
	const hooks = path.join(stateDir, 'hooks');
	const live = new Set();
	// What every job may push to a configuration repository (config-repos.mjs), for the two hooks.
	const listed = pushes.length ? JSON.stringify(pushes.map(({ address, branches, notes }) => ({ url: urlFor(address), branches, notes }))) : '';
	const locks = new Map();
	const urls = new Map(); // key -> one url: jobs that write one address in two cases share a clone, so they share its origin
	const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
	const readEnv = { ...gitEnv, LC_ALL: 'C' }; // git's own words, for NOT_READABLE_RE
	// The receiver's own git runs fire no hook: a job can write into the clone's hooks and config.
	const git = (cwd, args, extra = {}) => exec('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { env: gitEnv, timeoutMs, ...extra });
	const out = async (cwd, args) => { const r = await git(cwd, args); return r.code === 0 ? String(r.stdout).trim() : null; };
	const locked = (name, work) => {
		const next = (locks.get(name) ?? Promise.resolve()).then(work, work);
		locks.set(name, next.catch(() => {}));
		return next;
	};
	const keyOf = address => encodeURIComponent(address.toLowerCase());
	const cloneOf = key => path.join(clones, `${key}.git`);
	const fetchBranch = (dir, branch) => git(dir, ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { env: readEnv });
	const refusal = (address, stderr, otherwise) => NOT_READABLE_RE.test(String(stderr))
		? { code: 'repo-not-readable', error: `the GitHub token of this machine cannot read the repository ${address}, or there is no such repository` }
		: { error: `${otherwise}: ${tail(stderr)}` };
	// A job's worktree shares the clone's config, so the origin is set back before the receiver uses it.
	const pin = async (dir, url) => {
		await git(dir, ['config', '--unset-all', 'remote.origin.pushurl']);
		return (await git(dir, ['config', '--replace-all', 'remote.origin.url', url])).code === 0;
	};

	async function ensureClone(key, url) {
		const dir = cloneOf(key);
		if (fs.existsSync(path.join(dir, 'HEAD')) && await pin(dir, url)) return { dir };
		fs.rmSync(dir, { recursive: true, force: true });
		stateFolder(clones);
		// Made in a side folder and moved in whole, so a stopped clone never looks like a clone.
		const side = `${dir}.cloning-${process.pid}`;
		fs.rmSync(side, { recursive: true, force: true });
		const r = await exec('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--bare', '--quiet', url, side], { env: readEnv, timeoutMs });
		if (r.code !== 0) { fs.rmSync(side, { recursive: true, force: true }); return { stderr: r.stderr || (r.timedOut ? 'git clone hit the time limit' : '') }; }
		fs.renameSync(side, dir);
		return { dir };
	}

	// A bare clone has no origin/<default branch>; a check that reads what a push adds needs it.
	async function baseRef(dir) {
		const base = await out(dir, ['symbolic-ref', '--short', 'HEAD']);
		if (base && (await fetchBranch(dir, base)).code === 0) await git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${base}`]);
	}

	// Set by git config variables, after any the cell already has.
	function hookEnv(folder) {
		const n = Number(env.GIT_CONFIG_COUNT) || 0;
		return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'core.hooksPath', [`GIT_CONFIG_VALUE_${n}`]: folder, GIT_TERMINAL_PROMPT: '0' };
	}

	const committer = async dir => (await git(dir, ['var', 'GIT_COMMITTER_IDENT'])).code === 0 ? [] : ['-c', 'user.name=Job service', '-c', 'user.email=noreply@example.invalid'];

	async function saveEdits(dir) {
		if (await out(dir, ['status', '--porcelain']) === '') return null;
		// A git command stopped half-way leaves its index lock; the job is dead, so nothing holds it.
		const lock = await out(dir, ['rev-parse', '--git-path', 'index.lock']);
		if (lock) fs.rmSync(path.resolve(dir, lock), { force: true });
		let r = await git(dir, ['add', '-A']);
		if (r.code === 0) r = await git(dir, [...await committer(dir), 'commit', '--quiet', '-m', WIP_SUBJECT]);
		return r.code === 0 ? null : `the job's uncommitted edits could not be committed: ${tail(r.stderr)}`;
	}

	// Commits that could not be pushed. The clone ends with the cell, so they go back as a patch, but only when the guard and the
	// screen passed and the repository's own check refused: otherwise the patch could carry what the screen stopped.
	async function handBack(job, start, why, screened) {
		const result = { pushRefused: why };
		await git(job.dir, ['update-ref', `refs/kept/${job.branch}/${job.id}`, 'HEAD']);
		const patch = screened ? await git(job.dir, ['format-patch', '--stdout', `${start}..HEAD`]) : null;
		const text = patch?.code === 0 ? String(patch.stdout) : '';
		const fate = text && text.length <= PATCH_MAX
			? `the commits come back as a patch in the job's result (git am applies it to ${start.slice(0, 12)})`
			: 'the commits cannot go back safely, so they are lost with this cell';
		if (text && text.length <= PATCH_MAX) result.patch = text;
		result.note = `the job's commits could not be pushed to ${job.branch}: ${why}; ${fate}`;
		return result;
	}

	// The job's commits its agent did not push go to its branch through the same hook. When the branch moved on origin meanwhile,
	// they are replayed on its new tip and pushed again, never by force.
	async function pushLeft(job, extra) {
		let { start } = job;
		const head = await out(job.dir, ['rev-parse', 'HEAD']);
		if (!head) return { unsaved: 'the last commit of the checkout could not be read' };
		if (head === start) return {};
		const pinned = () => pin(job.clone, job.url);
		const fetchTip = () => locked(job.key, async () => await pinned() && (await fetchBranch(job.clone, job.branch)).code === 0 ? out(job.clone, ['rev-parse', `refs/remotes/origin/${job.branch}`]) : null);
		const holds = async ref => (await git(job.dir, ['merge-base', '--is-ancestor', 'HEAD', ref])).code === 0;
		let tip = await fetchTip();
		// Already on the branch, or no commit of its own beside the default branch.
		if ((tip && await holds(tip)) || await holds('refs/remotes/origin/HEAD')) return {};
		const push = async () => {
			if (!await pinned()) return { code: 1, stderr: "the clone's origin could not be set" };
			return exec('git', ['-C', job.dir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${job.branch}`], { env: { ...gitEnv, ...extra, ...job.env }, timeoutMs });
		};
		let pushed = await push();
		for (let tries = 0; pushed.code !== 0 && tries < 2; tries++) {
			tip = await fetchTip();
			if (!tip || tip === start || (await git(job.dir, ['merge-base', '--is-ancestor', tip, 'HEAD'])).code === 0) break;
			if ((await git(job.dir, [...await committer(job.dir), 'rebase', '--quiet', '--onto', tip, start, 'HEAD'])).code !== 0) {
				await git(job.dir, ['rebase', '--abort']);
				return handBack(job, start, `${job.branch} moved on origin and git could not join the job's commits to it`, false);
			}
			start = tip;
			pushed = await push();
		}
		if (pushed.code === 0) {
			// The commit origin took: a replay on a moved branch gave it a new id.
			const saved = await out(job.dir, ['rev-parse', 'HEAD']);
			return { note: `the receiver pushed the job's commits to ${job.branch}`, ...(saved ? { saved } : { unsaved: 'the id of the pushed commit could not be read' }) };
		}
		const why = tail(pushed.stderr) || (pushed.timedOut ? 'git push hit the time limit' : `git push exited ${pushed.code ?? 'without a code'}`);
		return handBack(job, start, why, String(pushed.stderr).includes(REPO_CHECK_REFUSED));
	}

	async function remove(clone, dir, hookDir) {
		if (clone) await git(clone, ['worktree', 'remove', '--force', dir]);
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(hookDir, { recursive: true, force: true });
		if (clone) await git(clone, ['worktree', 'prune']);
	}

	async function prepare({ jobId, address, branch, listFile, limiterOff = false, step = () => {} }) {
		if (!validAddress(address)) return { error: 'the repository must be given as owner/name' };
		if (!JOB_ID_RE.test(jobId ?? '')) return { error: 'jobId must be 12 lower-case hex characters' };
		if (!(typeof branch === 'string' && BRANCH_RE.test(branch) && !branch.includes('..'))) return { error: 'branch must be a branch name' };
		if (live.has(jobId)) return { error: 'this job already has a checkout' };
		const key = keyOf(address);
		if (!urls.has(key)) urls.set(key, urlFor(address));
		const url = urls.get(key);
		const dir = path.join(trees, jobId);
		const hookDir = path.join(hooks, jobId);
		live.add(jobId);
		let clone = null;
		const fail = async refused => { await locked(key, () => remove(clone, dir, hookDir)); live.delete(jobId); return refused; };
		try {
			const failed = await locked(key, async () => {
				step(`fetching branch ${branch} of ${address}`);
				const made = await ensureClone(key, url);
				if (made.stderr !== undefined) return refusal(address, made.stderr, `the repository ${address} could not be cloned`);
				clone = made.dir;
				const got = await fetchBranch(clone, branch);
				if (got.code !== 0) return refusal(address, got.stderr, `branch ${branch} could not be fetched from ${address}`);
				await baseRef(clone);
				stateFolder(trees);
				const added = await git(clone, ['worktree', 'add', '--detach', dir, `refs/remotes/origin/${branch}`]);
				return added.code === 0 ? null : { error: `a worktree of ${address} could not be made: ${tail(added.stderr)}` };
			});
			if (failed) return await fail(failed);
			const start = await out(dir, ['rev-parse', 'HEAD']);
			stateFolder(hooks);
			stateFolder(hookDir);
			// Who owns this job: a receiver that starts later sweeps only the folders whose owner is gone.
			fs.writeFileSync(path.join(hookDir, OWNER_FILE), String(process.pid), { mode: 0o600 });
			const args = [process.execPath, PREPUSH, branch, url, screen, listFile ?? '', screenSettings, listed].map(quote).join(' ');
			fs.writeFileSync(path.join(hookDir, 'pre-push'), `#!/bin/sh\nexec ${args} "$@"\n`, { mode: 0o700 });
			// The commit is read by the same screen before it is made, on this machine, which holds the private list (precommit.mjs).
			fs.writeFileSync(path.join(hookDir, 'pre-commit'), `#!/bin/sh\nexec ${[process.execPath, PRECOMMIT, url, screen, listFile ?? '', screenSettings, listed].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
			// The job's git and gh (outgoing.mjs), first on its PATH. The receiver's own push at the end does not need them.
			const bin = path.join(hookDir, 'bin'), guardFile = path.join(bin, 'settings.json');
			writeGuards(bin, { script: OUT_GUARD, args: [guardFile], env });
			fs.writeFileSync(guardFile, JSON.stringify({ hooks: hookDir, common: clone, url, branch, screen, list: listFile ?? '', settings: screenSettings, path: env.PATH, ...(limiterOff && { limiterOn: false }) }), { mode: 0o600 });
			const wiring = { ...hookEnv(hookDir), ...(env.CARGO_TARGET_DIR ? { CARGO_TARGET_DIR: path.join(env.CARGO_TARGET_DIR, key) } : {}) };
			step('the checkout is ready');
			const brief = PROTECTED.has(branch)
				? `Branch: ${branch}, which is read-only: every push is refused.\nWork path: ${dir}. Do all work there.\n\n`
				: `Push branch: ${branch}. This is the only branch you may push; push with \`git push origin HEAD:${branch}\`.\nWork path: ${dir}. Do all work there.\n\n`;
			// The answer says what happened to the work: `saved` (the full commit, only when origin took it), `saved: null` with
			// `nothing: true` when there was nothing to save, or `saved: null` with `unsaved`, the reason.
			// `keys`: what the job itself was given (a push may need them). The hook entries go last, so keys cannot replace them.
			const finish = async ({ stopped = false, keys = {} } = {}) => {
				const job = { id: jobId, key, branch, url, clone, dir, start, env: wiring };
				try {
					const failed = stopped ? await saveEdits(dir) : null;
					// A job that ended by itself keeps only its commits.
					const edits = stopped ? '' : await out(dir, ['status', '--porcelain']);
					const left = edits === null ? 'the edits of the checkout could not be read' : edits ? 'the job ended by itself and left edits it had not committed; they are not kept' : null;
					const { saved, unsaved, ...result } = await pushLeft(job, keys);
					const note = [failed, result.note].filter(Boolean).join('; ');
					const why = [failed, left, unsaved, result.pushRefused && result.note].filter(Boolean).join('; ');
					return { ...result, ...(note ? { note } : {}), ...(why ? { saved: null, unsaved: why } : saved ? { saved, pushed: [branch] } : { saved: null, nothing: true }) };
				} finally {
					await locked(key, async () => { await pin(clone, url); await remove(clone, dir, hookDir); });
					live.delete(jobId);
				}
			};
			return { dir, env: { ...wiring, PATH: [bin, env.PATH].filter(Boolean).join(path.delimiter) }, brief, finish };
		} catch (e) {
			return await fail({ error: `the checkout could not be made: ${tail(e?.message)}` });
		}
	}

	// A job another receiver still runs (one that started before this one) keeps its folders, whatever the retiring marks say.
	const ownedByLiveProcess = name => {
		try {
			const pid = Number.parseInt(fs.readFileSync(path.join(hooks, name, OWNER_FILE), 'utf8'), 10);
			return Number.isInteger(pid) && pid > 0 && alive(pid);
		} catch { return false; }
	};

	// What a dead process left: worktrees and hook folders of no live job, half-made clones.
	async function sweep() {
		for (const base of [trees, hooks]) {
			if (!fs.existsSync(base)) continue;
			for (const name of fs.readdirSync(base)) if (!live.has(name) && !ownedByLiveProcess(name)) fs.rmSync(path.join(base, name), { recursive: true, force: true });
		}
		if (!fs.existsSync(clones)) return;
		for (const name of fs.readdirSync(clones)) {
			const dir = path.join(clones, name);
			if (name.includes('.cloning-') && !name.endsWith(`.cloning-${process.pid}`)) fs.rmSync(dir, { recursive: true, force: true });
			else if (fs.existsSync(path.join(dir, 'HEAD'))) await git(dir, ['worktree', 'prune']);
		}
	}

	return { prepare, sweep };
}
