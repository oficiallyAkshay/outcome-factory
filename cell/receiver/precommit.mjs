// A job's pre-commit hook. The push screen (screen.mjs) holds the private list on this machine alone, so a refusal at the push comes
// back to the job's agent with no word and often too late. This hook asks the same screen about what a commit would hold, before the
// commit is made, and names each file it refuses. The word never leaves the screen: only the file's path and the rule's name are said.
// A refused file is a push the screen would refuse. It never weakens the push: the pre-push hook (prepush.mjs) still runs.
// A commit in a clone of a configuration repository that takes pushes (config-repos.mjs `pushes`) is asked about that repository, not the job's.
// argv: <origin url> <screen module> <hash list file> <screen settings file> [<pushes, as JSON>].
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sameRepo } from './prepush.mjs';

const ZERO = '0'.repeat(40);
const REF = 'refs/heads/precommit';
const FILES_MAX = 40;
export const REFUSED_COMMIT = 'commit refused: the push screen would refuse it';

// What the screen says of a refusal that is safe to repeat: the rule and the count, never a word.
const ruleOf = why => [...String(why ?? '').matchAll(/refused: ([\w:-]+) x(\d+)/g)].map(m => `${m[1]} x${m[2]}`).join(', ');

/**
 * { refused: [{ file, rule }], why } or null when the screen passes. git(args, { env, input }) returns trimmed stdout, or throws.
 * Each staged file is judged alone, as a commit on HEAD that adds only it, so the answer names the file and no more.
 */
export async function stagedRefusals({ git, screen, url, env = {}, use = {} }) {
	const names = git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT']).split('\0').filter(Boolean);
	if (!names.length) return null;
	const head = (() => { try { return git(['rev-parse', '--verify', '-q', 'HEAD']); } catch { return null; } })();
	const asked = async index => {
		const idx = index ? { GIT_INDEX_FILE: index } : {};
		const tree = git(['write-tree'], { env: idx });
		const sha = git(['-c', 'user.name=Job service', '-c', 'user.email=noreply@example.invalid', 'commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'check'], { env: idx });
		return screen({ url, lines: `${REF} ${sha} ${REF} ${ZERO}\n`, env, use });
	};
	const scratch = `${git(['rev-parse', '--git-path', 'precommit-index'])}.${process.pid}`;
	try {
		// The whole staged tree first: the one answer most commits need.
		const all = await asked(null);
		if (all?.code === 0) return null;
		const refused = [];
		for (const file of names.slice(0, FILES_MAX)) {
			fs.rmSync(scratch, { force: true });
			if (head) git(['read-tree', head], { env: { GIT_INDEX_FILE: scratch } });
			const entry = git(['ls-files', '-s', '-z', '--', file]).split('\0')[0];
			const m = /^(\d+) ([0-9a-f]+) \d\t/.exec(entry);
			if (!m) continue;
			git(['update-index', '--add', '--cacheinfo', `${m[1]},${m[2]},${file}`], { env: { GIT_INDEX_FILE: scratch } });
			const one = await asked(scratch);
			if (one?.code !== 0) refused.push({ file, rule: ruleOf(one?.why) });
		}
		return { refused, rest: Math.max(0, names.length - FILES_MAX), why: all?.why, whole: !refused.length };
	} finally { fs.rmSync(scratch, { force: true }); }
}

export function say({ refused, rest, whole }) {
	if (whole) return `${REFUSED_COMMIT}, but no single file of it is the cause, so the lines come from the files together. The text is private and is not shown. Write the changed pages another way and commit again.`;
	return [`${REFUSED_COMMIT}. Each file below holds a private word or a private name (the text is private and is not shown). Take it out of the file, or out of its name, then commit again:`,
		...refused.map(r => `  ${r.file}${r.rule ? ` (${r.rule})` : ''}`), ...(rest ? [`  and ${rest} more staged files were not read`] : [])].join('\n');
}

async function main([jobUrl, screenModule, listFile, settingsFile, pushes]) {
	let use = {};
	if (settingsFile) try { use = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { process.stderr.write('[cell] commit refused: the settings of the screen could not be read\n'); return 1; }
	const { screen } = await import(pathToFileURL(screenModule).href);
	const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|QUARANTINE_PATH)$/.test(k)));
	const git = (args, { env: more = {} } = {}) => {
		const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: { ...base, ...more }, maxBuffer: 1 << 26 });
		if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
		return r.stdout.replace(/\n$/, '');
	};
	const here = (() => { try { return git(['remote', 'get-url', '--push', 'origin']); } catch { return null; } })();
	const url = (pushes ? JSON.parse(pushes) : []).find(p => sameRepo(p.url, here))?.url ?? jobUrl;
	const env = { ...base, ...(listFile ? { SPILLPROOF_LIST: listFile } : {}) };
	const found = await stagedRefusals({ git, screen, url, env, use: { ...use, list: listFile } });
	if (!found) return 0;
	process.stderr.write(`[cell] ${say(found)}\n`);
	return 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(await main(process.argv.slice(2)).catch(() => { process.stderr.write('[cell] commit refused: the check did not finish\n'); return 1; }));
}
