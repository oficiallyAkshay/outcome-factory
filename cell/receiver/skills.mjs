// The skills of a Linux cell, at its start: a git clone of each skills repository the setting names, and a link to each listed skill in
// the skills folder of the job's Claude. ./start.sh runs this file as root, beside the receiver, so the clones are root's and a job can
// read them but not change them. Like Spillproof (./spillproof.mjs), it is a root step: the receiver waits for its answer, <root>/result.json.
// A cell has no private name: the repositories and the skills are only in the cell's settings.
//   CELL_SKILLS_REPOS  a JSON list of repository addresses (owner/name); each is cloned to <root>/<name>
//   CELL_SKILLS        a JSON list of `<name>:<path in that clone>`; each path is linked as <skills folder>/<last part of the path>
// A clone that fails does not stop the cell: it is in the answer as `failed`, the cell says so on /health and in its sheet, and the engine
// sends no design step there.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, validAddress } from './lib.mjs';

export const ROOT = '/opt/skills';
const CELL_USER = { uid: 1000, gid: 1000 }; // `node` in the image
const SKILLS_DIR = '/home/node/.claude/skills';
const CLONE_MS = 120_000;
const CHECK_MS = 30_000;
export const WAIT_MS = 300_000;

const list = (text, what) => {
	if (!String(text ?? '').trim()) return [];
	let v; try { v = JSON.parse(text); } catch { throw new Error(`${what} is not a JSON list`); }
	if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`${what} is not a list of text`);
	return v;
};
const nameOf = address => address.split('/')[1];
const inside = (base, rel) => { const p = path.resolve(base, rel); return p === base || p.startsWith(`${base}${path.sep}`) ? p : null; };

/** Clones each repository under `root` (emptied first) and links each listed skill into `skillsDir`. Resolves with { commits, linked } or { failed: [reason] }. */
export async function installSkills({ root = ROOT, skillsDir = SKILLS_DIR, repos, skills, env, token, as, run = exec, urlFor = r => `https://github.com/${r}.git`, log = () => {} }) {
	const failed = [];
	let repoList, skillList;
	try { repoList = list(repos, 'CELL_SKILLS_REPOS'); skillList = list(skills, 'CELL_SKILLS'); } catch (e) { return { failed: [e.message] }; }
	if (!repoList.length || !skillList.length) return { failed: ['no skills are set: CELL_SKILLS_REPOS and CELL_SKILLS name none'] };
	const bad = repoList.filter(r => !validAddress(r));
	if (bad.length) return { failed: ['CELL_SKILLS_REPOS holds an address that is not owner/name'] };
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true, mode: 0o755 });
	const git = (args, timeoutMs) => run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { env: { ...env, ...(token ? { GH_TOKEN: token } : {}), GIT_TERMINAL_PROMPT: '0' }, timeoutMs });
	const commits = {};
	const started = Date.now();
	await Promise.all(repoList.map(async address => {
		const name = nameOf(address), dir = path.join(root, name);
		const cloned = await git(['clone', '--quiet', '--depth', '1', urlFor(address), dir], CLONE_MS);
		if (cloned.code !== 0) { failed.push(`the skills repository ${name} could not be cloned (${cloned.timedOut ? 'time limit' : `exit ${cloned.code}`})`); return; }
		const head = await git(['-C', dir, 'rev-parse', 'HEAD'], CHECK_MS);
		if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) { failed.push(`the skills repository ${name} has no readable commit`); return; }
		commits[name] = head.stdout.trim();
	}));
	log(`skills cloned in ${Math.round((Date.now() - started) / 1000)} s`);
	const linked = [];
	if (!failed.length) {
		fs.mkdirSync(skillsDir, { recursive: true });
		for (const entry of skillList) {
			const [name, rel] = entry.split(':');
			const target = name && rel && commits[name] ? inside(path.join(root, name), rel) : null;
			if (!target || !fs.existsSync(target)) { failed.push(`the skill ${entry} is not in the clones`); continue; }
			const link = path.join(skillsDir, path.basename(target));
			fs.rmSync(link, { recursive: true, force: true });
			fs.symlinkSync(target, link);
			linked.push(path.basename(target));
		}
		// The folders made here belong to the cell's user, as the rest of its Claude folder does; the links stay root's.
		if (as) for (const d of [path.dirname(skillsDir), skillsDir]) try { fs.chownSync(d, as.uid, as.gid); } catch { /* not root: a test */ }
	}
	return failed.length ? { failed, commits } : { commits, linked };
}

/** What the root step wrote; a step that gives no answer in time has failed. With no repositories set there is no step to wait for. */
export async function skillsResult({ repos, root = ROOT, waitMs = WAIT_MS, pollMs = 100 } = {}) {
	if (!String(repos ?? '').trim()) return { failed: ['no skills are set: CELL_SKILLS_REPOS names none'] };
	for (const end = Date.now() + waitMs; ;) {
		try { return JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8')); } catch { /* not yet */ }
		if (Date.now() >= end) return { failed: [`the skills could not be cloned: no answer in ${waitMs / 1000} s`] };
		await new Promise(resolve => setTimeout(resolve, pollMs));
	}
}

/** What /health and the sheet say of it: the commit of each clone, and why it failed. */
export const skillsHealth = r => ({ ...(r.commits && Object.keys(r.commits).length ? { commits: r.commits } : {}), ...(r.linked ? { linked: r.linked } : {}), ...(r.failed?.length ? { failed: r.failed } : {}) });

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.umask(0o022);
	const { CELL_SKILLS_REPOS: repos, CELL_SKILLS: skills, ...env } = process.env;
	const token = fs.readFileSync(0, 'utf8').trim(); // start.sh writes it there, so it is in no argument and no variable
	const result = await installSkills({ repos, skills, env, token, as: CELL_USER, log: text => process.stderr.write(`[cell] ${text}\n`) });
	fs.mkdirSync(ROOT, { recursive: true });
	const file = path.join(ROOT, 'result.json');
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(result));
	fs.renameSync(`${file}.tmp`, file);
}
