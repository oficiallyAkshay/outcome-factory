// Spillproof cloned at a cell's start (cell/receiver/spillproof.mjs): fake GitHub pages, a local repository with one tag for each
// release, and a small stand-in scanner in each. Git and the push screen are the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { installSpillproof, rootStep, settleInstalled, spillproofResult } from '../cell/receiver/spillproof.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { createCheckouts } from '../cell/receiver/checkout.mjs';
import { screen, LIST_HEADER } from '../cell/receiver/screen.mjs';
import { ownTools } from '../cell/receiver/mac-tools.mjs';
import { toolList } from '../cell/receiver/checks.mjs';

const REPO = 'example/spillproof', RELEASES = `https://github.com/${REPO}/releases`;
// The faults: `blind` finds no secret, `deaf` reads no list, `broken` refuses all, `falls` stops with no finding on any leak, `open` takes
// a list command that fails or prints nothing for a list. takes: 'hashes' (as 0.2.0) or 'words' (as 0.3.0, from the command).
const scanner = (fault, takes = 'hashes') => `
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
const fault = ${JSON.stringify(fault)}, say = text => { process.stderr.write('spillproof pre-push: ' + text + '\\n'); process.exit(1); };
if (fault === 'broken') say('refused: the settings cannot be read');
const words = ${takes === 'words'}, command = process.env.SPILLPROOF_PRIVATE_LIST_COMMAND;
if (words ? !command : !process.env.SPILLPROOF_WORDLIST) say('refused: no private list is set');
const given = words && spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
if (words && fault !== 'open' && (given.status !== 0 || !given.stdout.trim())) say('refused: the command did not answer');
const list = (words ? given.stdout : fs.readFileSync(process.env.SPILLPROOF_WORDLIST, 'utf8')).split('\\n'), salt = words || list.find(l => l.startsWith('salt=')).slice(5);
const text = execFileSync('git', ['-C', process.argv[3], 'show', fs.readFileSync(0, 'utf8').split(' ')[1]], { encoding: 'utf8' });
const secret = /ghp_\\w{36}/.test(text), word = text.split(/\\W+/).some(w => w && list.includes(words ? w : createHash('sha256').update(salt + '\\0' + w).digest('hex')));
if (fault === 'falls' && (secret || word)) say('refused: gitleaks is not installed');
if (secret && fault !== 'blind') say('refused: gitleaks:github-pat x1');
if (word && fault !== 'deaf') say('refused: private-word x1');
`;

// releases: [version, fault, takes], newest first.
function world(t, releases, { branch } = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-spillproof-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const origin = path.join(base, 'origin'), root = path.join(base, 'spillproof'), lines = [], asked = [];
	const git = (...args) => execFileSync('git', ['-C', origin, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...args], { stdio: 'pipe' });
	fs.mkdirSync(path.join(origin, 'bin'), { recursive: true });
	git('init', '-q', '-b', 'main');
	for (const [version, fault, takes] of releases.toReversed()) {
		fs.writeFileSync(path.join(origin, 'bin', 'spillproof.mjs'), `// ${version}\n${scanner(fault, takes)}`);
		git('add', 'bin');
		git('commit', '-q', '-m', version);
		if (branch === version) git('branch', `v${version}`); else git('tag', `v${version}`);
	}
	const fetchImpl = async (url, { signal }) => {
		asked.push(url);
		assert.ok(signal instanceof AbortSignal);
		if (url === `${RELEASES}/latest`) return new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/v${releases[0][0]}` } });
		if (url.startsWith(`${RELEASES}.atom`)) return new Response(url.includes('after=') ? '' : releases.map(([v]) => `<link rel="alternate" type="text/html" href="${RELEASES}/tag/v${v}"/>`).join(''));
		return new Response('<a href="/x">x</a> released this <time>');
	};
	const given = { root, repo: REPO, major: 0, env: { PATH: process.env.PATH, HOME: base }, urlFor: () => `file://${origin}`, fetchImpl, pauseMs: 1, log: line => lines.push(line) };
	const install = over => installSpillproof({ ...given, ...over });
	const step = over => rootStep({ ...given, home: base, hashes: false, ...over });
	return { base, root, lines, asked, install, step };
}

test('the newest release is cloned and checked, and the log names it with the seconds', async t => {
	const w = world(t, [['0.3.0'], ['0.2.0']]);
	fs.mkdirSync(path.join(w.root, 'old'), { recursive: true });
	assert.deepEqual(await w.install(), { version: '0.3.0', kind: 'hashes', cli: path.join(w.root, 'current', 'bin', 'spillproof.mjs') });
	assert.match(w.lines.at(-1), /^Spillproof 0\.3\.0 cloned and checked in \d+\.\d s$/);
	assert.deepEqual(fs.readdirSync(w.root).sort(), ['0.3.0', 'current'], 'what an earlier start left is gone');
	assert.match(fs.readFileSync(path.join(w.root, 'current', 'bin', 'spillproof.mjs'), 'utf8'), /^\/\/ 0\.3\.0/);
	assert.ok(w.asked.every(url => !url.includes('api.github.com')));
});

for (const [fault, why] of [['blind', /it lets a planted secret pass/], ['deaf', /it lets a planted word of the private list pass/], ['broken', /it refuses a clean change/], ['falls', /it does not find a planted secret/]]) {
	test(`the newest is ${fault}: the release before it is used`, async t => {
		const w = world(t, [['0.3.0', fault], ['0.2.0'], ['0.1.0']]);
		assert.equal((await w.install()).version, '0.2.0');
		assert.match(w.lines[0], why);
		assert.match(w.lines[1], /^Spillproof 0\.2\.0 is used and not the newest release, which failed: 0\.3\.0: it /);
		assert.equal(fs.readlinkSync(path.join(w.root, 'current')), '0.2.0');
		assert.equal(fs.existsSync(path.join(w.root, '0.3.0')), false);
	});
}

test('a branch with the name of the tag is not the release', async t => {
	const w = world(t, [['0.3.0'], ['0.2.0']], { branch: '0.3.0' });
	assert.equal((await w.install()).version, '0.2.0');
	assert.match(w.lines[0], /not at the release tag/);
});

test('two fail: older ones are tried, 6 in all', async t => {
	const w = world(t, Array.from({ length: 7 }, (_, i) => [`0.${7 - i}.0`])), tried = [];
	const upTo = good => ({ check: async ({ cli }) => { const v = path.basename(path.dirname(path.dirname(cli))); tried.push(v); if (v !== good) throw new Error('it is bad'); } });
	assert.equal((await w.install(upTo('0.2.0'))).version, '0.2.0');
	tried.length = 0;
	const { version, failed } = await w.install(upTo('0.1.0'));
	assert.equal(version, undefined);
	assert.deepEqual(tried, ['0.7.0', '0.6.0', '0.5.0', '0.4.0', '0.3.0', '0.2.0']);
	assert.equal(failed[0].match(/it is bad/g).length, 6);
});

test('all fail: /health answers 503 with the reason and no job is taken', async t => {
	const w = world(t, [['0.3.0', 'blind'], ['0.2.0', 'broken']]);
	const { version, failed } = await w.install();
	assert.equal(version, undefined);
	assert.equal(fs.existsSync(path.join(w.root, 'current')), false);
	assert.match(failed[0], /^Spillproof could not be cloned and checked: 0\.3\.0: it lets a planted secret pass; 0\.2\.0: it refuses a clean change/);
	const service = createService({ config: { stateDir: path.join(w.base, 'state'), scratch: w.base, slots: 1 }, token: 't', spillproof: version, health: async () => failed });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(() => service.close());
	const url = `http://127.0.0.1:${service.server.address().port}`;
	const health = await fetch(`${url}/health`);
	assert.deepEqual([health.status, (await health.json()).failed], [503, failed]);
	const run = await fetch(`${url}/run`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ kind: 'judgment', prompt: 'p' }) });
	assert.deepEqual([run.status, (await run.json()).code], [503, 'cell-unfit']);
});

test('every program has a time limit, and the scanner and its git run as the given user', async t => {
	const w = world(t, [['0.3.0']]);
	const { exec } = await import('../cell/receiver/lib.mjs');
	const limits = [];
	await w.install({ run: (cmd, args, o) => { limits.push(o.timeoutMs); return exec(cmd, args, o); }, as: { uid: process.getuid(), gid: process.getgid() } });
	assert.ok(limits.length >= 3 && limits.every(ms => ms > 0));
});

test('the receiver waits for the answer of the root step; no answer in time is a failure', async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-spillproof-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	assert.match((await spillproofResult({ repo: REPO, root, waitMs: 20, pollMs: 5 })).failed[0], /no answer/);
	assert.match((await spillproofResult({ root })).failed[0], /names no repository/);
	const waiting = spillproofResult({ repo: REPO, root, waitMs: 5000, pollMs: 5 });
	fs.writeFileSync(path.join(root, 'result.json'), '{"version":"0.3.0"}');
	assert.deepEqual(await waiting, { version: '0.3.0' });
});

test("the screen reads the remote's main before it starts the scanner", async t => {
	const { base } = world(t, [['0.3.0']]);
	const list = path.join(base, 'list'), ran = [];
	fs.writeFileSync(list, `${LIST_HEADER}\n`);
	const use = { cli: list, kind: 'hashes', list, path: process.env.PATH, home: base };
	const run = (cmd, args) => { ran.push(args[0]); return { status: 0 }; };
	const r = await screen({ url: 'https://github.com/example/app.git', lines: `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${'0'.repeat(40)}\n`, use, env: {}, ask: async () => 'public', run });
	assert.deepEqual([r.code, ran], [0, ['fetch', list]]);
});

test('the tool list names the major for a Linux cell and the pinned commit for a Mac; the image runs only the clone as root', () => {
	const tools = toolList();
	assert.deepEqual(tools.spillproof, { major: 0 });
	const mac = list => ownTools(list).find(tool => tool.key === 'spillproof');
	assert.equal(mac(tools).version, tools.macSpillproof.commit);
	assert.match(tools.macSpillproof.commit, /^[0-9a-f]{40}$/);
	assert.equal(mac({ spillproof: { major: 0 } }), undefined);
	const start = fs.readFileSync(new URL('../cell/receiver/start.sh', import.meta.url), 'utf8').split('\n').filter(l => l && !l.startsWith('#'));
	const step = start.find(l => l.includes('spillproof.mjs'));
	assert.match(step, /^\(printf '%s' "\$GH_TOKEN" \| env -i .* &\)$/);
	assert.equal(step.match(/GH_TOKEN/g).length, 1, 'the token is in no argument and no variable of the root step');
	assert.match(step, /CELL_SPILLPROOF_HASHES="\$\{CELL_SPILLPROOF_HASHES:\+yes\}"/, 'the root step gets no hash list');
	assert.match(start.at(-1), /^exec setpriv --reuid=node .* node cell\/receiver\/main\.mjs$/);
});

// A made-up list command that names a made-up private repository, as a real one does.
const NAMED = 'example/private-words';
const listCommand = (w, text = 'madeupword\n# a note\nsecondword\n') => {
	const file = path.join(w.base, 'words');
	fs.writeFileSync(file, text);
	return `: ${NAMED}; cat '${file}'`;
};

test('with a list command the newest release that reads words is used, and one that reads hashes still works', async t => {
	const w = world(t, [['0.3.0', undefined, 'words'], ['0.2.0']]), command = listCommand(w);
	const got = await w.step({ command, hashes: true });
	assert.deepEqual(got, { version: '0.3.0', kind: 'command', cli: path.join(w.root, 'current', 'bin', 'spillproof.mjs'), path: process.env.PATH, home: w.base, command });
	assert.equal(w.lines[0], 'the command for the private list gives 2 entries');
	const old = await world(t, [['0.4.0', undefined, 'hashes']]).step({ command, hashes: true });
	assert.deepEqual([old.version, old.kind, old.command], ['0.4.0', 'hashes', undefined], 'the kind goes by what the release does, not by its number');
	const none = await world(t, [['0.4.0', undefined, 'hashes']]).step({ command });
	assert.match(none.failed[0], /it refuses a clean change/, 'a release that needs hashes cannot serve with none');
	assert.doesNotMatch(JSON.stringify([w.lines, none]), /madeupword|private-words/);
});

for (const [fault, why] of [['deaf', /it lets a planted word of the private list pass/], ['open', /it lets a push pass with a list command that fails/]]) {
	test(`the newest reads words and is ${fault}: the release before it is used`, async t => {
		const w = world(t, [['0.3.0', fault, 'words'], ['0.2.0']]);
		const { version, kind } = await w.step({ command: listCommand(w), hashes: true });
		assert.deepEqual([version, kind], ['0.2.0', 'hashes']);
		assert.match(w.lines[1], why);
	});
}

test('a list command that does not answer: hashes serve, else no job is taken and nothing names the repository', async t => {
	const w = world(t, [['0.3.0'], ['0.2.0']]);
	const check = async ({ cli, kind }) => { if (kind !== 'hashes' || cli.includes('0.3.0')) throw new Error('it refuses a clean change'); };
	for (const [command, why] of [[`echo ${NAMED} >&2; exit 1`, 'failed'], [listCommand(w, '# none\n\n'), 'gave an empty list'], [`: ${NAMED}; sleep 5; echo x`, 'gave no answer in 0.3 s']]) {
		w.lines.length = 0;
		const got = await w.step({ command, hashes: true, listMs: 300, check });
		assert.deepEqual([got.version, got.kind, got.command], ['0.2.0', 'hashes', undefined]);
		assert.equal(w.lines[0], `the command for the private list ${why}: the hash list is used instead`);
		const none = await w.step({ command, listMs: 300, check });
		assert.deepEqual(none, { failed: ['Spillproof cannot be used: the command for the private list does not answer, and there is no hash list'] });
		assert.doesNotMatch(JSON.stringify([w.lines, none]), /private-words/);
	}
});

test('the GitHub token reaches the real list command and nothing else of the root step', async t => {
	const w = world(t, [['0.3.0', undefined, 'words']]), seen = [];
	const { exec } = await import('../cell/receiver/lib.mjs');
	const got = await w.step({ command: '[ -n "$GH_TOKEN" ] && echo madeupword', token: 'made-up', run: (cmd, args, o) => { seen.push(o.env); return exec(cmd, args, o); } });
	assert.equal(got.kind, 'command');
	assert.ok(seen.length && seen.every(env => !env.GH_TOKEN));
	assert.doesNotMatch(JSON.stringify(got), /made-up/);
});

test('a Mac settles the way for its installed copy; with no list command it takes the hash list with no check', async t => {
	const w = world(t, []), cli = path.join(w.base, 'cli.mjs'), command = listCommand(w), env = { PATH: process.env.PATH, HOME: w.base };
	const settle = over => settleInstalled({ cli, command, hashes: true, env, log: line => w.lines.push(line), ...over });
	const use = { cli, path: env.PATH, home: w.base };
	assert.deepEqual(await settle({ command: undefined, check: () => assert.fail('no check') }), { ...use, kind: 'hashes' });
	fs.writeFileSync(cli, scanner(undefined, 'words'));
	assert.deepEqual(await settle(), { ...use, kind: 'command', command });
	fs.writeFileSync(cli, scanner());
	assert.deepEqual(await settle(), { ...use, kind: 'hashes' });
	assert.match((await settle({ hashes: false })).failed[0], /^the installed Spillproof failed its check: it refuses a clean change/);
	assert.match((await settle({ command: 'false', hashes: false })).failed[0], /does not answer/);
});

test('the screen refuses a public push with no list, an empty list, or a command that fails or is slow, and says why', async t => {
	const w = world(t, []), ran = [];
	const run = (cmd, args, o) => (cmd === '/bin/sh' ? spawnSync(cmd, args, o) : (ran.push(args[0]), { status: 0 }));
	const push = (command, ask = 'public', listMs = 30_000) => screen({ url: 'https://github.com/example/app.git', lines: `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${'0'.repeat(40)}\n`, use: { cli: import.meta.filename, kind: 'command', command, path: process.env.PATH, home: w.base }, listMs, env: {}, ask: async () => ask, run });
	for (const [command, why] of [[undefined, 'is missing on this cell'], ['exit 3', 'failed'], ['true', 'gave an empty list'], ['sleep 5; echo x', 'gave no answer in 0.3 s']]) {
		// Only the slow command gets the short limit: on a loaded machine a shell alone can take longer than it.
		for (const seen of ['public', 'unknown']) assert.deepEqual(await push(command, seen, /^sleep/.test(command) ? 300 : undefined), { code: 1, why: `the command for the private list ${why}` });
		assert.deepEqual(await push(command, 'private'), { code: 0 });
	}
	assert.deepEqual(ran, [], 'the scanner did not start');
	assert.deepEqual(await push(listCommand(w)), { code: 0 });
});

test("a job's variables and files name no other program, command or settings for the screen", async t => {
	const w = world(t, []), bin = path.join(w.base, 'bin'), seen = [];
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, 'cat'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
	const env = { PATH: bin, HOME: bin, GH_TOKEN: 'made-up', GH_HOST: 'x.invalid', SPILLPROOF_CLI: 'x', SPILLPROOF_LIST: 'x', SPILLPROOF_CONFIG: 'x', SPILLPROOF_GITLEAKS: 'x', SPILLPROOF_PRIVATE_LIST_COMMAND: 'x', NODE_OPTIONS: 'x', BASH_ENV: 'x', SPILLPROOF_HOME: w.base };
	const command = listCommand(w), use = { cli: import.meta.filename, kind: 'command', command, path: process.env.PATH, home: w.base };
	const run = (cmd, args, o) => { seen.push([cmd, args[0], o.env]); return cmd === '/bin/sh' ? spawnSync(cmd, args, o) : { status: 1, stderr: `refused: ${command}` }; };
	const r = await screen({ url: 'https://github.com/example/app.git', lines: `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${'0'.repeat(40)}\n`, use, env, ask: async () => 'public', run });
	assert.deepEqual(r, { code: 1, why: 'refused: [the command]' }, 'a refusal never shows the command');
	const base = { GH_TOKEN: 'made-up', SPILLPROOF_HOME: w.base, PATH: process.env.PATH, HOME: w.base, GIT_TERMINAL_PROMPT: '0' };
	assert.deepEqual(seen.map(s => s[1]), ['-c', 'fetch', import.meta.filename]);
	const { SPILLPROOF_CONFIG: settings, ...last } = seen[2][2];
	assert.deepEqual([seen[0][2], seen[1][2], last], [base, base, { ...base, SPILLPROOF_PRIVATE_LIST_COMMAND: command }]);
	assert.equal(fs.readFileSync(settings, 'utf8').trim(), '{}');
});

test('the hook gives the screen what the start settled, and refuses when that cannot be read', async t => {
	const w = world(t, [['0.3.0']]), origin = path.join(w.base, 'origin'), settings = path.join(w.base, 'result.json'), stub = path.join(w.base, 'stub.mjs');
	fs.writeFileSync(stub, 'export const screen = async ({ use }) => ({ code: 1, why: JSON.stringify(use) });');
	const env = { PATH: process.env.PATH, HOME: w.base, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' };
	execFileSync('git', ['-C', origin, 'branch', 'work']);
	const checkouts = createCheckouts({ root: path.join(w.base, 'scratch'), stateDir: path.join(w.base, 'state'), env, screen: stub, screenSettings: settings, urlFor: () => origin });
	const push = async jobId => {
		const job = await checkouts.prepare({ jobId, address: 'example/app', branch: 'work', listFile: 'words' });
		execFileSync('git', ['-C', job.dir, 'commit', '-q', '--allow-empty', '-m', 'work'], { env });
		return (await job.finish()).pushRefused;
	};
	assert.match(await push('0'.repeat(12)), /the settings of the screen could not be read/);
	fs.writeFileSync(settings, '{"kind":"command","command":"c"}');
	assert.match(await push('1'.repeat(12)), /\{"kind":"command","command":"c","list":"words"\}/);
});
