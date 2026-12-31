// Pool Shark installed at a cell's start (cell/receiver/poolshark.mjs), with a fake GitHub, a fake npm registry and fake programs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { installPoolshark, REGISTRY } from '../cell/receiver/poolshark.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { ownTools } from '../cell/receiver/mac-tools.mjs';
import { toolList } from '../cell/receiver/checks.mjs';

const REPO = 'example/poolshark', RELEASES = `https://github.com/${REPO}/releases`;
const entry = tag => `<entry><link rel="alternate" type="text/html" href="${RELEASES}/tag/${tag}"/><title>${tag}</title></entry>`;
const PAGE = { release: '<a href="/x">x</a> released this <time>', prerelease: '<span class="Label">Pre-release</span> <a href="/x">x</a> released this <time>', tag: '<a href="/x">x</a> tagged this <time>' };
const sha512 = body => `sha512-${createHash('sha512').update(body).digest('base64')}`;

// tags: the feed, newest first, as [tag, kind]; latest: what /releases/latest names; bad: { version: the step that fails }.
function world(t, { tags, latest, bad = {}, major = 0, perPage = 10, answer = () => null }) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-poolshark-'));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const w = { root: path.join(base, 'release'), asked: [], ran: [], lines: [] };
	const html = (body, status = 200) => new Response(body, { status });
	w.fetchImpl = async (url, { signal } = {}) => {
		w.asked.push(url);
		assert.ok(signal instanceof AbortSignal, `${url} has no time limit`);
		const own = answer(url, w.asked);
		if (own) return own;
		if (url === `${RELEASES}/latest`) return latest ? new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/${latest}` } }) : html('', 404);
		if (url.startsWith(`${RELEASES}.atom`)) {
			const after = new URL(url).searchParams.get('after');
			const from = after ? tags.findIndex(([tag]) => tag === after) + 1 : 0;
			return html(`<feed>${tags.slice(from, from + perPage).map(([tag]) => entry(tag)).join('')}</feed>`);
		}
		const kind = tags.find(([tag]) => url === `${RELEASES}/tag/${tag}`)?.[1];
		if (kind) return html(PAGE[kind]);
		const version = /(\d+\.\d+\.\d+)(\.tgz)?$/.exec(url)?.[1];
		if (url === `${REGISTRY}/${version}`) return Response.json({ dist: { integrity: sha512(`package ${version}`), tarball: `${REGISTRY}/-/poolshark-${version}.tgz`, attestations: bad[version] === 'provenance' ? undefined : { provenance: {} } } });
		if (url === `${REGISTRY}/-/poolshark-${version}.tgz`) return html(bad[version] === 'download' ? 'something else' : `package ${version}`);
		throw new Error(`not a page of this test: ${url}`);
	};
	w.run = async (cmd, args, { env, timeoutMs }) => {
		w.ran.push([path.basename(cmd), args[0]]);
		assert.ok(timeoutMs > 0);
		assert.equal(env.POOLSHARK_NO_FORWARD, '1');
		const version = /release\/(\d+\.\d+\.\d+)/.exec([cmd, ...args].join(' '))[1];
		const code = { npm: bad[version] === 'npm' ? 1 : 0, '--version': 0, 'self-test': bad[version] === 'check' ? 1 : 3 }[cmd === 'npm' ? 'npm' : args[0]];
		return { code, stdout: args[0] === '--version' ? `${version}\n` : '', stderr: '' };
	};
	w.install = () => installPoolshark({ root: w.root, repo: REPO, major, env: { PATH: '/bin' }, fetchImpl: w.fetchImpl, run: w.run, log: line => w.lines.push(line), pauseMs: 1 });
	return w;
}
const release = (...tags) => tags.map(tag => [tag, 'release']);

test('the latest release is installed and checked, and the log names it with the seconds', async t => {
	const w = world(t, { tags: release('v0.10.6', 'v0.10.5'), latest: 'v0.10.6' });
	fs.mkdirSync(path.join(w.root, 'old'), { recursive: true });
	assert.deepEqual(await w.install(), { version: '0.10.6', bin: path.join(w.root, '0.10.6', 'node_modules', '.bin') });
	assert.deepEqual(w.ran, [['npm', 'install'], ['poolshark', '--version'], ['poolshark', 'self-test']]);
	assert.match(w.lines.at(-1), /^Pool Shark 0\.10\.6 installed in \d+\.\d s$/);
	assert.deepEqual(fs.readdirSync(w.root), ['0.10.6'], 'what an earlier start left is gone');
	assert.ok(w.asked.every(url => !url.includes('api.github.com')));
});

for (const step of ['check', 'npm', 'download', 'provenance']) test(`the latest fails its ${step}: the release before it is used`, async t => {
	const w = world(t, { tags: release('v0.10.0', 'v0.9.4', 'v0.9.3'), latest: 'v0.10.0', bad: { '0.10.0': step } });
	assert.equal((await w.install()).version, '0.9.4');
	assert.deepEqual(fs.readdirSync(w.root), ['0.9.4']);
	assert.match(w.lines[0], /^Pool Shark 0\.10\.0: /);
});

test('both fail: a third is not tried, /health answers 503 with the reason and no job is taken', async t => {
	const w = world(t, { tags: release('v0.3.0', 'v0.2.0', 'v0.1.0'), latest: 'v0.3.0', bad: { '0.3.0': 'check', '0.2.0': 'download' } });
	const { version, failed } = await w.install();
	assert.equal(version, undefined);
	assert.deepEqual(failed, ['Pool Shark could not be installed: 0.3.0: its self-test failed (exit 1); 0.2.0: the download does not match its sha512']);
	const service = createService({ config: { stateDir: path.join(w.root, 'state'), scratch: w.root, slots: 1 }, token: 't', poolshark: version, health: async () => failed });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(() => service.close());
	const url = `http://127.0.0.1:${service.server.address().port}`;
	const health = await fetch(`${url}/health`);
	assert.deepEqual([health.status, await health.json()], [503, { ok: false, draining: false, cell: 0, version: '0.0.0', slots: { limit: 1, inUse: 0 }, callSlots: null, failed }]);
	const run = await fetch(`${url}/run`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ kind: 'judgment', prompt: 'p' }) });
	assert.deepEqual([run.status, (await run.json()).code], [503, 'cell-unfit']);
});

test('a release of another major is skipped, also when it fills whole pages of the feed', async t => {
	const tags = release('v1.2.0', 'v1.1.0', 'v1.0.0', 'v0.11.0', 'v0.10.6');
	const w = world(t, { tags, latest: 'v1.2.0', perPage: 2 });
	assert.equal((await w.install()).version, '0.11.0');
	assert.ok(!w.asked.some(url => /\/1\.\d/.test(url)), 'nothing of the other major is downloaded');
	const none = await world(t, { tags, latest: 'v1.2.0', major: 2, perPage: 2 }).install();
	assert.match(none.failed[0], /no published release of major version 2/);
});

test('a prerelease, by its tag or by its mark, and a tag with only a draft are skipped', async t => {
	const tags = [['v0.13.0-rc.1', 'prerelease'], ['v0.12.0', 'prerelease'], ['v0.11.0', 'tag'], ['v0.10.6', 'release'], ['v0.10.5', 'prerelease'], ['v0.10.4', 'tag'], ['v0.10.3', 'release']];
	assert.equal((await world(t, { tags, latest: 'v0.10.6' }).install()).version, '0.10.6');
	assert.equal((await world(t, { tags, latest: 'v0.10.6', bad: { '0.10.6': 'check' } }).install()).version, '0.10.3');
	// With no answer from /releases/latest the feed alone leaves them out too.
	assert.equal((await world(t, { tags, latest: null }).install()).version, '0.10.6');
});

test('a download that fails once is tried again; pages that stay down are the reason', async t => {
	const tags = release('v0.2.0');
	const once = world(t, { tags, latest: 'v0.2.0', answer: (url, asked) => url.endsWith('.tgz') && asked.filter(u => u === url).length === 1 ? new Response('', { status: 502 }) : null });
	assert.equal((await once.install()).version, '0.2.0');
	const down = await world(t, { tags, latest: 'v0.2.0', answer: () => new Response('', { status: 429 }) }).install();
	assert.match(down.failed[0], /^Pool Shark could not be installed: .*releases\.atom: answered 429$/);
});

test('the tool list names the major for a Linux cell and a Mac, and holds no pinned Mac commit', () => {
	const tools = toolList();
	assert.deepEqual(tools.poolshark, { major: 0 });
	assert.equal(tools.macPoolshark.commit, undefined);
	assert.equal(tools.macPoolshark.major, 0);
	assert.match(tools.macPoolshark.min, /^\d+\.\d+\.\d+$/);
	const mac = list => ownTools(list).find(tool => tool.key === 'poolshark');
	assert.equal(mac(tools), undefined, 'a Mac follows the releases, it installs no commit');
	assert.deepEqual(mac({ macPoolshark: { commit: 'abc' } }), { key: 'poolshark', name: 'poolshark', version: 'abc' });
	assert.equal(mac({ poolshark: { major: 0 } }), undefined);
});
