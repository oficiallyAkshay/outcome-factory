// Spillproof cloned at a cell's start (cell/receiver/spillproof.mjs): fake GitHub pages, a local repository with one tag for each
// release, and a small stand-in scanner in each. Git and the push screen are the real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { installSpillproof, spillproofResult } from '../cell/receiver/spillproof.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { screen, LIST_HEADER } from '../cell/receiver/screen.mjs';
import { ownTools } from '../cell/receiver/mac-tools.mjs';
import { toolList } from '../cell/receiver/checks.mjs';

const REPO = 'example/spillproof', RELEASES = `https://github.com/${REPO}/releases`;
// The faults: `blind` finds no secret, `deaf` reads no list, `broken` refuses all, `falls` stops with no finding on any leak.
const scanner = fault => `
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const fault = ${JSON.stringify(fault)}, say = text => { process.stderr.write('spillproof pre-push: ' + text + '\\n'); process.exit(1); };
if (fault === 'broken') say('refused: the settings cannot be read');
const list = fs.readFileSync(process.env.SPILLPROOF_WORDLIST, 'utf8').split('\\n'), salt = list.find(l => l.startsWith('salt=')).slice(5);
const text = execFileSync('git', ['-C', process.argv[3], 'show', fs.readFileSync(0, 'utf8').split(' ')[1]], { encoding: 'utf8' });
const secret = /ghp_\\w{36}/.test(text), word = text.split(/\\W+/).some(w => list.includes(createHash('sha256').update(salt + '\\0' + w).digest('hex')));
if (fault === 'falls' && (secret || word)) say('refused: gitleaks is not installed');
if (secret && fault !== 'blind') say('refused: gitleaks:github-pat x1');
if (word && fault !== 'deaf') say('refused: private-word x1');
`;

// releases: [version, fault], newest first.
function world(t, releases, { branch } = {}) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-spillproof-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const origin = path.join(base, 'origin'), root = path.join(base, 'spillproof'), lines = [], asked = [];
	const git = (...args) => execFileSync('git', ['-C', origin, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
	fs.mkdirSync(path.join(origin, 'bin'), { recursive: true });
	git('init', '-q', '-b', 'main');
	for (const [version, fault] of releases.toReversed()) {
		fs.writeFileSync(path.join(origin, 'bin', 'spillproof.mjs'), `// ${version}\n${scanner(fault)}`);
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
	const install = over => installSpillproof({ root, repo: REPO, major: 0, env: { PATH: process.env.PATH, HOME: base }, urlFor: () => `file://${origin}`, fetchImpl, pauseMs: 1, log: line => lines.push(line), ...over });
	return { base, root, lines, asked, install };
}

test('the newest release is cloned and checked, and the log names it with the seconds', async t => {
	const w = world(t, [['0.3.0'], ['0.2.0']]);
	fs.mkdirSync(path.join(w.root, 'old'), { recursive: true });
	assert.deepEqual(await w.install(), { version: '0.3.0' });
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
		assert.equal(fs.readlinkSync(path.join(w.root, 'current')), '0.2.0');
		assert.equal(fs.existsSync(path.join(w.root, '0.3.0')), false);
	});
}

test('a branch with the name of the tag is not the release', async t => {
	const w = world(t, [['0.3.0'], ['0.2.0']], { branch: '0.3.0' });
	assert.equal((await w.install()).version, '0.2.0');
	assert.match(w.lines[0], /not at the release tag/);
});

test('both fail: a third is not tried, /health answers 503 with the reason and no job is taken', async t => {
	const w = world(t, [['0.3.0', 'blind'], ['0.2.0', 'broken'], ['0.1.0']]);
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
	const run = (cmd, args) => { ran.push(args[0]); return { status: 0 }; };
	const r = await screen({ url: 'https://github.com/example/app.git', lines: `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${'0'.repeat(40)}\n`, env: { SPILLPROOF_CLI: list, SPILLPROOF_LIST: list }, ask: async () => 'public', run });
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
	assert.match(start.find(l => l.includes('spillproof.mjs')), /^\(env -i .* &\)$/);
	assert.match(start.at(-1), /^exec setpriv --reuid=node .* node cell\/receiver\/main\.mjs$/);
});
