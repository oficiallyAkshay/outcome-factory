// The `git` and `gh` of a cell's job (outgoing.mjs), with the screen of its push hook (screen.mjs). Spillproof reads commits the remote
// lacks, so a text goes to it as a file of a commit nobody pushes, and commits that were pushed already go to it as copies.
// argv: the settings file checkout.mjs wrote, the program, what was typed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { guard, realCommits } from './outgoing.mjs';
import { cellLimit } from './limit.mjs';
import { repoOf, visibility } from './screen.mjs';

const [file, tool, ...args] = process.argv.slice(2);
const ZERO = '0'.repeat(40);

try {
	const s = JSON.parse(fs.readFileSync(file, 'utf8')), slug = repoOf(s.url);
	const git = (list, input) => {
		const r = spawnSync('git', ['-C', s.common, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Outcome Factory', '-c', 'user.email=noreply@outcome-factory.invalid', ...list], { input, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, PATH: s.path } });
		if (r.status !== 0) throw new Error(`git ${list[0]} failed`);
		return r.stdout;
	};
	const read = async (branch, commit, ask) => {
		const { screen } = await import(pathToFileURL(s.screen).href);
		const use = s.settings ? JSON.parse(fs.readFileSync(s.settings, 'utf8')) : {};
		const seen = await screen({ url: s.url, lines: `refs/heads/${branch} ${commit} refs/heads/${branch} ${ZERO}\n`, use: { ...use, list: s.list }, env: { ...process.env, ...(s.list ? { SPILLPROOF_LIST: s.list } : {}) }, ...(ask && { ask }) });
		return seen?.code === 0 ? null : seen?.why ?? 'the screen gave no answer';
	};
	const main = () => git(['rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}']).trim();
	process.exit(await guard(tool, args, {
		...s, limit: cellLimit(process.env, { enabled: s.limiterOn !== false }), bin: path.dirname(file), slug, branches: [s.branch],
		screenTexts: async ({ texts, own, repos }) => {
			// The keys this job was given, by name: a value in a text is refused whatever the repository.
			const kept = String(process.env.CELL_SECRET_NAMES ?? '').split(' ').map(n => process.env[n]).filter(v => v?.length >= 8);
			for (const [where, text] of Object.entries(texts)) if (kept.some(v => text.includes(v))) return `${where}: a secret value of this session`;
			// Another repository than the job's own counts as public unless GitHub's page says that it is private.
			if (!own && repos.length && (await Promise.all(repos.map(r => (r ? visibility(r) : 'public')))).every(v => v === 'private')) return null;
			const base = main(), blob = git(['hash-object', '-w', '--stdin'], Object.values(texts).join('\n')).trim();
			const tree = git(['mktree'], `${git(['ls-tree', base])}100644 blob ${blob}\ttext-of-a-github-write.md\n`).trim();
			const why = await read(s.branch, git(['commit-tree', tree, '-p', base, '-m', 'Text of a GitHub write']).trim(), own ? undefined : async () => 'public');
			return why && `the text (${Object.keys(texts).join(', ')}): ${why}`;
		},
		screenCommit: async ({ commit, branch }) => {
			// The newest main, into no branch: its own commits are no work of this job.
			const copies = new Map(), tip = git(['ls-remote', s.url, 'HEAD']).split('\t')[0];
			git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', s.url, 'HEAD']);
			for (const c of git(['rev-list', '--reverse', '--topo-order', commit, '--not', main(), tip]).split('\n').filter(Boolean)) {
				const text = git(['cat-file', 'commit', c]).replace(/^parent ([0-9a-f]+)$/gm, (l, p) => (copies.has(p) ? `parent ${copies.get(p)}` : l));
				copies.set(c, git(['hash-object', '-t', 'commit', '-w', '--stdin'], `${text}\n`).trim());
			}
			return copies.has(commit) ? realCommits(await read(branch, copies.get(commit)), copies) : null;
		},
	}));
} catch (e) {
	process.stderr.write(`[cell] ${tool} refused: the check of what goes out did not finish (${e.message})\n`);
	process.exit(1);
}
