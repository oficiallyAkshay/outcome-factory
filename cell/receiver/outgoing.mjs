// The `git` and `gh` an agent session finds first on its PATH: what would leave with a push that skips its hook, or in the text of a
// GitHub write, is stopped here. The reads and the refusals are the same on every machine; the screen itself is the caller's: the
// engine's own on its machine (adapters/agent/out-guard.mjs), Spillproof on a cell (out-guard.mjs). A session that calls a program by
// its full path is not stopped. Only node built-ins: a cell holds no engine code.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;
// The options of git that take the next word, before the command.
const GIT_VALUE = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'];
// The everyday commands go straight to git, with no node start. Git takes no alias for a command of its own.
const GIT_STRAIGHT = 'add am apply blame branch cat-file check-ignore checkout cherry-pick clean clone commit config describe diff fetch for-each-ref grep hook init log ls-files ls-remote ls-tree merge merge-base mv notes pull rebase reflog remote reset restore rev-list rev-parse rm show show-ref stash status switch symbolic-ref tag update-index update-ref worktree';

const find = (name, env) => String(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(d => path.join(d, name)).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } });

/** Writes the two programs into `dir`: each starts `script` with `args`, its own name and what was typed. Returns the folder. */
export function writeGuards(dir, { script, args, env = process.env, node = process.execPath }) {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const start = name => `exec ${[node, '--no-warnings', script, ...args].map(quote).join(' ')} ${name} "$@"\n`;
	const git = find('git', env);
	const straight = git ? `skip=\nfor a in "$@"; do\n\tif [ -n "$skip" ]; then skip=; continue; fi\n\tcase "$a" in\n\t\t${GIT_VALUE.join('|')}) skip=1 ;;\n\t\t-*) ;;\n\t\t${GIT_STRAIGHT.split(' ').join('|')}) exec ${quote(git)} "$@" ;;\n\t\t*) break ;;\n\tesac\ndone\n` : '';
	for (const [name, body] of [['git', straight], ['gh', '']]) fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}${start(name)}`, { mode: 0o755 });
	return dir;
}

// ---- git ---------------------------------------------------------------------------------------------------------------------
function gitCall(args) {
	let i = 0;
	while (i < args.length && args[i].startsWith('-')) i += GIT_VALUE.includes(args[i]) ? 2 : 1;
	return { globals: args.slice(0, i), sub: args[i], rest: args.slice(i + 1) };
}

// ---- gh ----------------------------------------------------------------------------------------------------------------------
const TOPS = ['pr', 'issue', 'release', 'gist', 'repo', 'label', 'project', 'discussion', 'workflow', 'run', 'variable', 'api'];
const READS = ['view', 'list', 'status', 'checks', 'diff', 'checkout', 'download', 'watch', 'clone', 'get', 'verify', 'verify-asset', 'field-list', 'item-list', 'set-default'];
const TEXT_FLAGS = ['-b', '--body', '-t', '--title', '-n', '--notes', '-c', '--comment', '-d', '--desc', '--description', '--subject'];
// The options of `gh api` that take the next word: any other word is the address.
const API_VALUE = ['-X', '--method', '-f', '--raw-field', '-F', '--field', '--input', '-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '--hostname'];
const FILE_FLAGS = ['-F', '--body-file', '--notes-file', '--input', '--recover', '--template', '-T'];
const COMMITS = /\/(contents\/|git\/(blobs|trees|commits|refs|tags)\b|merges$)/;
const COMMIT_CALLS = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|createCommitOnBranch|mergeBranch|createRef|updateRefs?)\b/;
const refuse = why => Object.assign(new Error(why), { refused: true });
// JSON hides a line end and a letter behind a backslash, so a word after one would not be read as a word.
const plain = t => t.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\[nrt]/g, '\n');

// Each word with the flag it belongs to: `--x=v`, `-xv` and `-x v`. A word that begins with a dash can also be the text of the flag
// before it (a list in a body), so it is kept whole as `loose`, which is only read.
function words(args) {
	return args.flatMap((a, i) => {
		const long = /^(--[\w-]+)=([^]*)$/.exec(a), short = /^(-[A-Za-z])=?([^]+)$/.exec(a);
		const before = args[i - 1] ?? '', flag = /^--[\w-]+$/.test(before) ? before : /^-[A-Za-z]+$/.test(before) ? `-${before.at(-1)}` : null;
		if (long || short) return [{ flag: (long ?? short)[1], value: (long ?? short)[2] }, ...(flag ? [{ flag, value: a, loose: true }] : [])];
		return [{ flag, value: a, ...(a.startsWith('-') && a !== '-' && { loose: true }) }];
	});
}

/**
 * What a `gh` call sends out, or null for a read: { texts: { where: text }, repos, merge?, input? }. repos: the repositories it
 * names, with '' for a place that is no repository; none: that of the folder. input: what was on stdin, which gh must still get. Throws a refusal for a
 * call that cannot be read.
 */
export function ghOut(args, { env = process.env, stdin = () => fs.readFileSync(0, 'utf8') } = {}) {
	const read = words(args), loose = read.filter(w => w.loose), all = read.filter(w => !w.loose), isRepo = w => w.flag === '-R' || w.flag === '--repo';
	const repos = all.filter(isRepo).map(w => w.value), rest = all.filter(w => !isRepo(w));
	const [top, sub] = rest.map(w => w.value);
	if (!TOPS.includes(top) || (top !== 'api' && (!sub || READS.includes(sub)))) return null;
	const api = top === 'api', last = names => rest.findLast(w => names.includes(w.flag))?.value;
	const method = (last(['-X', '--method']) ?? (rest.some(w => ['-f', '-F', '--field', '--raw-field', '--input'].includes(w.flag)) ? 'POST' : 'GET')).toUpperCase();
	if (api && ['GET', 'HEAD'].includes(method)) return null;
	const texts = {}, out = { texts, repos };
	const add = (where, text) => { const t = plain(String(text)); texts[where] = `${texts[where] ? `${texts[where]}\n` : ''}${text}${t === text ? '' : `\n${t}`}`; };
	let graphql = false, route = '', files = 0;
	for (const w of loose) add(w.flag ?? 'text', w.value);
	for (const [i, w] of rest.entries()) {
		const { flag, value } = w;
		if (i === 0 || (!api && i === 1)) continue;
		if (api && !API_VALUE.includes(flag) && !route) {
			route = value; graphql = value === 'graphql';
			const named = /^\/?repos\/([^/]+\/[^/?]+)/.exec(value)?.[1];
			if (named && !named.includes('{')) repos.push(named);
			else if (!named && !graphql) repos.push('');
			add('address', value.replace(/^\/?repos\/[^/]+\/[^/?]+/, ''));
			continue;
		}
		const url = !TEXT_FLAGS.includes(flag) && /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues|discussions|releases)\/[\w./-]+$/.exec(value);
		if (url) { repos.push(url[1]); continue; }
		if (top === 'repo' && sub !== 'create' && !flag && /^[\w.-]+\/[\w.-]+$/.test(value)) { repos.push(value); continue; }
		const upload = ['gist', 'release'].includes(top) && !TEXT_FLAGS.includes(flag) ? value.split('#')[0] : null;
		const file = api ? (flag === '--input' ? value : ['-F', '--field'].includes(flag) ? /^[^=]*=@([^]+)$/.exec(value)?.[1] : null) : FILE_FLAGS.includes(flag) ? value : upload && (upload === '-' || fs.existsSync(upload)) ? upload : null;
		const where = flag ?? 'text';
		if (file) files++;
		if (file === '-') { out.input ??= stdin(); add(`${where} (standard input)`, out.input); continue; }
		const stat = file ? fs.statSync(file, { throwIfNoEntry: false }) : null;
		if (stat && !stat.isFile()) throw refuse(`${file} is no plain file, so its text cannot be read before it goes out. Write the text in a file and name that file`);
		if (!stat) { add(where, value); continue; }
		add(where, api ? value.split('=@')[0] : file === upload ? `${path.basename(file)} ${value.split('#')[1] ?? ''}` : '');
		add(`${where} (the file)`, fs.readFileSync(file, 'utf8'));
	}
	if (top === 'gist' && sub === 'create' && !files) throw refuse('name the file of the gist, so its text can be read before it goes out');
	const said = Object.values(texts).join('\n');
	if (graphql && !/\bmutation\b/.test(said)) return null;
	if (/\/pulls\/\d+\/merge$/.test(route)) throw refuse('merge with `gh pr merge <number> --squash`, which reads the pushed commits first');
	if ((method !== 'DELETE' && COMMITS.test(route)) || (graphql && COMMIT_CALLS.test(said))) throw refuse('commits go out only with `git push`, and to main only with `gh pr merge <number> --squash`');
	// A gist and a call that names no repository go to a place nobody named: it is not taken for this one.
	if (['gist', 'project'].includes(top) || graphql || (top === 'repo' && sub === 'create')) repos.push('');
	else if (!repos.length && env.GH_REPO) repos.push(env.GH_REPO);
	out.repos = repos.map(r => r.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/\.git$/, '').toLowerCase());
	if (top === 'pr' && sub === 'merge' && !args.includes('--disable-auto')) out.merge = { commit: last(['--match-head-commit']) ?? null, named: rest.slice(2).filter(w => !w.flag).map(w => w.value) };
	return out;
}

/**
 * The screen reads copies of the pushed commits, so its refusal names ids no repository holds. This gives it the ids of the branch's own
 * commits. why: the refusal, or null. copies: a map from each commit to its copy.
 */
export function realCommits(why, copies) {
	if (!why) return why;
	const own = [...copies].map(([commit, copy]) => [copy, commit]);
	return why.replace(/\b[0-9a-f]{7,40}\b/g, id => own.find(([copy]) => copy.startsWith(id))?.[1].slice(0, id.length) ?? id);
}

/**
 * Runs what was typed, or refuses it. bin: the folder of the two programs. hooks, common, url, slug, remote, branches: the hooks folder,
 * the git folder, the remote's address, the repository (owner/name), the remote's name and the branches of this session.
 * screenTexts({ texts, own, repos }) and screenCommit({ commit, branch }) give the reason to refuse, or null. Returns the exit code.
 * limit: { kind(tool, args), take(kind, key) -> the reason to refuse or null, settle(kind, key, { code, err }) }: the turn from the
 * limiter that each GitHub write and push takes after the screen and before it goes out. With none (a cell, whose own guard holds the
 * turn), the write goes out as before.
 * gate: { before(tool, args) -> the line that stops it or null, after(tool, args, { run, say }) }: a check of its own around a write,
 * before its turn and after it passed (the engine's Spillproof check of a repository going public). With none, there is no such check.
 */
export async function guard(tool, args, { limit, gate, err = t => process.stderr.write(t), bin, hooks, common, url, slug, remote = 'origin', branches = [], screenTexts, screenCommit, env = process.env, run = spawnSync, say = t => process.stderr.write(`${t}\n`) }) {
	const real = p => { try { return fs.realpathSync(p); } catch { return p; } }, own = real(bin);
	const clean = { ...env, PATH: String(env.PATH ?? '').split(path.delimiter).filter(d => d && real(d) !== own).join(path.delimiter) };
	const start = (list, input) => { const r = run(tool, list, { env: clean, ...(input !== undefined && { input }), stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'] }); if (r.error) say(`${tool}: ${r.error.message}`); return r.status ?? 1; };
	// A write takes its turn from the limiter first and tells it how the write ended; its stderr is kept for that and passed on.
	const sent = async (list, input) => {
		const held = await gate?.before(tool, list);
		if (held) { say(held); return 1; }
		const passed = async code => { if (code === 0) await gate?.after(tool, list, { run: again => start(again), say }); };
		const kind = limit?.kind(tool, list);
		if (!kind) { const code = start(list, input); await passed(code); return code; }
		const key = `job:${env.OF_RUN ?? 'run'}:${randomBytes(6).toString('hex')}`;
		const why = await limit.take(kind, key);
		if (why) return no(why);
		const r = run(tool, list, { env: clean, ...(input !== undefined && { input }), encoding: 'utf8', stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'pipe'] });
		if (r.error) say(`${tool}: ${r.error.message}`);
		if (r.stderr) err(r.stderr);
		const code = r.status ?? 1;
		await passed(code);
		await limit.settle(kind, key, { code, err: r.stderr ?? r.error?.message ?? '' });
		return code;
	};
	const ask = list => { const r = run('git', list, { env: clean, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); return r.status === 0 ? r.stdout.trim() : null; };
	const inRepo = (globals = []) => { const at = ask([...globals, 'rev-parse', '--path-format=absolute', '--git-common-dir']); return !!at && real(at) === real(common); };
	const no = why => { say(`Outcome Factory refused this ${tool} ${tool === 'gh' ? args.slice(0, 2).join(' ') : 'push'}: ${why}`); return 1; };
	try {
		if (tool === 'git') {
			const { globals, sub, rest } = gitCall(args);
			const pushes = ['push', 'send-pack', 'http-push'].includes(sub), alias = sub && !pushes ? ask([...globals, 'config', '--get', `alias.${sub}`]) : null;
			if (!pushes && !/\b(push|send-pack|http-push)\b/.test(alias ?? '')) return start(args);
			// A session may work in other repositories too (a test makes its own): only a push of the run's repository is held to its hook.
			const ours = inRepo(globals) || (!!url && (rest.includes(url) || (ask([...globals, 'config', '--get-regexp', '^remote\\..*url$']) ?? '').split('\n').some(l => l.endsWith(` ${url}`))));
			if (!ours) return start(args);
			const NEXT = 'Run `git push` with no such option. When its hook refuses, fix what it names, commit and push again.';
			if (sub !== 'push') return no(`\`git ${sub}\` skips the hook that reads what goes out. ${NEXT}`);
			const end = rest.indexOf('--');
			if (rest.slice(0, end < 0 ? undefined : end).some(a => a.startsWith('--no-veri'))) return no(`--no-verify skips the hook that reads what goes out. ${NEXT}`);
			if ([...globals, env.GIT_CONFIG_PARAMETERS ?? ''].some(a => /core\.hookspath/i.test(a))) return no(`another core.hooksPath skips the hook that reads what goes out. ${NEXT}`);
			// The hooks folder once more, last: it wins over a changed variable or config file.
			return sent([...globals, '-c', `core.hooksPath=${hooks}`, sub, ...rest]);
		}
		const out = ghOut(args, { env });
		if (!out) return start(args);
		const mine = out.repos.length ? out.repos.every(r => r === String(slug ?? '').toLowerCase() && r) : inRepo();
		const why = await screenTexts({ texts: out.texts, own: mine, repos: out.repos });
		if (why) return no(`${why}. Nothing was sent. Take that out or say it another way, then run the command again.`);
		if (!out.merge || !mine) return sent(args, out.input);
		const branch = branches.find(b => out.merge.named.includes(b)) ?? branches[0];
		// GitHub itself then refuses the merge when the pull request holds another commit than the one read here.
		const commit = ask(['rev-parse', '--verify', '-q', `${out.merge.commit ?? `refs/remotes/${remote}/${branch}`}^{commit}`]);
		if (!commit) return no(`the commit to merge is not in this checkout, so it cannot be read. Fetch or push the branch, then name its newest commit: gh pr merge <number> --squash --match-head-commit <commit>`);
		const bad = await screenCommit({ commit, branch });
		if (bad) return no(`the pushed commits do not pass the screen: ${bad}. Nothing was merged. Fix the commits as it says, push, then merge the new commit.`);
		return sent(out.merge.commit ? args : [...args, '--match-head-commit', commit], out.input);
	} catch (e) {
		return no(e.refused ? `${e.message}.` : `what goes out could not be read (${e.message}), so nothing was sent. Try once more; when it stays, end your turn and give this line.`);
	}
}
