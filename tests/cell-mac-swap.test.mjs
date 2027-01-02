// A Mac's job service takes a new Pool Shark release by itself (cell/receiver/mac-swap.mjs): fake GitHub, npm and programs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createSwap, ensureRelease } from '../cell/receiver/mac-swap.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { REGISTRY } from '../cell/receiver/poolshark.mjs';

const REPO = 'example/poolshark', RELEASES = `https://github.com/${REPO}/releases`;
const sha512 = body => `sha512-${createHash('sha512').update(body).digest('base64')}`;
const RELEASED = '<a href="/x">x</a> released this <time>';

// tags: the feed, newest first; bad: { version: 'check' } fails the self-test of that release; pinned: what the pinned copy says.
function world(t, { tags, bad = {}, pinned = '0.10.0' }) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-mac-swap-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const w = { base, stateDir: path.join(base, 'state'), lines: [], ran: [] };
	w.fetchImpl = async url => {
		const html = body => new Response(body);
		if (url === `${RELEASES}/latest`) return new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/${tags[0]}` } });
		if (url.startsWith(`${RELEASES}.atom`)) return html(`<feed>${url.includes('after=') ? '' : tags.map(tag => `<entry><link rel="alternate" type="text/html" href="${RELEASES}/tag/${tag}"/></entry>`).join('')}</feed>`);
		if (tags.some(tag => url === `${RELEASES}/tag/${tag}`)) return html(RELEASED);
		const version = /(\d+\.\d+\.\d+)(\.tgz)?$/.exec(url)?.[1];
		if (url === `${REGISTRY}/${version}`) return Response.json({ dist: { integrity: sha512(`package ${version}`), tarball: `${REGISTRY}/-/poolshark-${version}.tgz`, attestations: { provenance: {} } } });
		if (url === `${REGISTRY}/-/poolshark-${version}.tgz`) return html(`package ${version}`);
		throw new Error(`not a page of this test: ${url}`);
	};
	w.run = async (cmd, args) => {
		w.ran.push([path.basename(cmd), args[0]]);
		if (args[0] === 'pinned.mjs') return { code: 0, stdout: `${pinned}\n`, stderr: '' };
		const version = /poolshark-releases\/(\d+\.\d+\.\d+)/.exec([cmd, ...args].join(' '))[1];
		if (cmd === 'npm') { const bin = path.join(w.stateDir, 'poolshark-releases', version, 'node_modules', '.bin'); fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'poolshark'), ''); }
		const code = cmd === 'npm' ? 0 : args[0] === '--version' ? 0 : bad[version] === 'check' ? 1 : 3;
		return { code, stdout: args[0] === '--version' ? `${version}\n` : '', stderr: '' };
	};
	w.swap = () => createSwap({ stateDir: w.stateDir, node: '/usr/bin/node', cli: 'pinned.mjs', repo: REPO, env: { PATH: '/bin' }, fetchImpl: w.fetchImpl, run: w.run, log: line => w.lines.push(line), pauseMs: 1 });
	return w;
}

test('a new feature release is taken with no hand step, and the pinned copy is used until then', async t => {
	const w = world(t, { tags: ['v0.11.0', 'v0.10.0'] });
	const swap = await w.swap();
	assert.deepEqual([swap.version(), swap.command()], ['0.10.0', ['/usr/bin/node', 'pinned.mjs']]);
	await swap.check();
	assert.equal(swap.version(), '0.11.0');
	assert.equal(swap.command()[0], path.join(w.stateDir, 'poolshark-releases', '0.11.0', 'node_modules', '.bin', 'poolshark'));
	assert.deepEqual(swap.alarms(), []);
	assert.deepEqual(w.ran.slice(-2), [['poolshark', '--version'], ['poolshark', 'self-test']]);
	assert.equal((await w.swap()).version(), '0.11.0', 'a restart keeps the release taken');
});

test('a release of the next major version is not taken', async t => {
	const w = world(t, { tags: ['v1.0.0'] });
	const swap = await w.swap();
	await swap.check();
	assert.equal(swap.version(), '0.10.0');
	assert.deepEqual(swap.alarms(), []);
	assert.ok(!fs.existsSync(path.join(w.stateDir, 'poolshark-releases')));
});

test('a release that fails its self-test leaves the version in use and gives one alarm', async t => {
	const w = world(t, { tags: ['v0.11.0', 'v0.10.0'], bad: { '0.11.0': 'check' } });
	const swap = await w.swap();
	await swap.check();
	await swap.check();
	assert.equal(swap.version(), '0.10.0');
	assert.deepEqual(swap.alarms(), ['Pool Shark 0.11.0 is not used: its self-test failed (exit 1); 0.10.0 stays in use']);
	assert.ok(!fs.existsSync(path.join(w.stateDir, 'poolshark-releases', '0.11.0')));
});

// A stand-in for `poolshark run`: waits for the file named by the prompt, then says which copy it is.
const copy = (dir, name) => {
	const file = path.join(dir, `${name}.cjs`);
	fs.writeFileSync(file, `const fs = require('fs'); const p = fs.readFileSync(0, 'utf8').split('\\n').pop();
const wait = setInterval(() => { if (p === 'now' || fs.existsSync(p)) { clearInterval(wait); process.stdout.write(JSON.stringify({ result: '${name}', lane: 'pool', account: 1 })); } }, 20);`);
	return [process.execPath, file];
};

test('a job that started before the move ends on its own version, and the next job starts on the new one', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-mac-swap-job-'));
	const go = path.join(dir, 'go');
	let using = copy(dir, 'old');
	const next = copy(dir, 'new');
	const service = createService({ config: { stateDir: path.join(dir, 'state'), scratch: path.join(dir, 'scratch'), slots: 2, service: { repos: {} } }, token: 't', env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, checkouts: {}, keys: { all: async () => ({}) }, killGraceMs: 200,
		swap: { command: () => using, version: () => using === next ? '0.11.0' : '0.10.0', alarms: () => [] } });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const url = `http://127.0.0.1:${service.server.address().port}`;
	const call = async (route, body) => (await fetch(url + route, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer t', 'x-protocol-version': '1' }, body: body && JSON.stringify(body) })).json();
	const end = async id => { for (;;) { const r = await fetch(`${url}/jobs/${id}?hold=2`, { headers: { authorization: 'Bearer t', 'x-protocol-version': '1' } }); if (r.status !== 202) return r.json(); } };
	const first = await call('/run', { protocol: 1, kind: 'judgment', prompt: go, detach: true });
	await new Promise(r => setTimeout(r, 300));
	using = next; // the move
	const second = await call('/run', { protocol: 1, kind: 'judgment', prompt: 'now', detach: true });
	assert.equal((await end(second.jobId)).result, 'new');
	fs.writeFileSync(go, '');
	const done = await end(first.jobId);
	assert.deepEqual([done.exitCode, done.result], [0, 'old']);
});

test('/health names the version in use, and the alarm, and stays 200', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-mac-swap-health-'));
	const service = createService({ config: { stateDir: path.join(dir, 'state'), scratch: dir, slots: 1 }, token: 't',
		swap: { command: () => ['poolshark'], version: () => '0.11.0', alarms: () => ['Pool Shark 0.12.0 is not used: x; 0.11.0 stays in use'] } });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(async () => { await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const r = await fetch(`http://127.0.0.1:${service.server.address().port}/health`);
	const body = await r.json();
	assert.deepEqual([r.status, body.poolshark, body.alarms], [200, '0.11.0', ['Pool Shark 0.12.0 is not used: x; 0.11.0 stays in use']]);
});

const shimOf = w => path.join(w.base, 'bin', 'poolshark');
const tagOf = file => /^# Pool Shark (\d+\.\d+\.\d+) \(tag v\1\)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];

test('a new release moves the command shim to it with no hand step, and the shim names its tag', async t => {
	const w = world(t, { tags: ['v0.11.0', 'v0.10.0'] });
	const shim = shimOf(w);
	const swap = await createSwap({ stateDir: w.stateDir, node: '/usr/bin/node', cli: 'pinned.mjs', repo: REPO, env: { PATH: '/bin' }, shim, fetchImpl: w.fetchImpl, run: w.run, log: () => {}, pauseMs: 1 });
	assert.equal(tagOf(shim), '0.10.0');
	await swap.check();
	assert.equal(tagOf(shim), '0.11.0');
	const text = fs.readFileSync(shim, 'utf8');
	assert.ok(text.includes(path.join(w.stateDir, 'poolshark-releases', '0.11.0')), 'it runs the folder of that release');
	assert.equal(fs.statSync(shim).mode & 0o777, 0o700);
});

test('a release that fails its start check leaves the shim on the last good release', async t => {
	const w = world(t, { tags: ['v0.11.1', 'v0.11.0', 'v0.10.0'], bad: { '0.11.1': 'check' } });
	const shim = shimOf(w);
	const make = () => createSwap({ stateDir: w.stateDir, node: '/usr/bin/node', cli: 'pinned.mjs', repo: REPO, env: { PATH: '/bin' }, shim, fetchImpl: w.fetchImpl, run: w.run, log: () => {}, pauseMs: 1 });
	const swap = await make();
	const before = fs.readFileSync(shim, 'utf8');
	await swap.check();
	assert.equal(fs.readFileSync(shim, 'utf8'), before);
	assert.equal(swap.version(), '0.10.0');
	assert.match(swap.alarms()[0], /0\.11\.1 is not used/);
	assert.equal(fs.existsSync(path.join(w.stateDir, 'poolshark-releases', '0.11.1')), false, 'the failed release is not kept');
});

test('the first install takes the newest release from the floor on, keeps one in use, and fails with none', async t => {
	const w = world(t, { tags: ['v0.12.0', 'v0.11.8'] });
	const ask = (extra = {}) => ensureRelease({ stateDir: w.stateDir, repo: REPO, major: 0, min: '0.11.8', env: { PATH: '/bin' }, fetchImpl: w.fetchImpl, run: w.run, pauseMs: 1, ...extra });
	assert.equal((await ask()).version, '0.12.0');
	w.fetchImpl = async () => { throw new Error('offline'); };
	assert.equal((await ask({ fetchImpl: w.fetchImpl })).version, '0.12.0', 'the release in use is kept without a look');
	const old = world(t, { tags: ['v0.11.7'] });
	await assert.rejects(ensureRelease({ stateDir: old.stateDir, repo: REPO, major: 0, min: '0.11.8', env: { PATH: '/bin' }, fetchImpl: old.fetchImpl, run: old.run, pauseMs: 1 }), /no Pool Shark release/);
});
