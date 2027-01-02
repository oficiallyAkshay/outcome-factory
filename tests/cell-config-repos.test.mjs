// The configuration repositories of a machine (cell/receiver/config-repos.mjs): local repositories stand for the listed ones, and git is the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseList, pushRules, updateAll, serveHelper, askHelper, receiverRepos, START_MS, UPDATE_LEAST_MS } from '../cell/receiver/config-repos.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { exec } from '../cell/receiver/lib.mjs';
import { checkSettings, serviceEnv } from '../cell/mac.mjs';
import { main as client } from '../cell/client.mjs';

const env = { PATH: process.env.PATH, HOME: os.tmpdir() };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', `user.email=${['t', 'example.invalid'].join('\u0040')}`, ...args], { encoding: 'utf8' }).trim();
// A folder that is read only cannot be removed as it is.
function open(dir) {
	const s = fs.lstatSync(dir);
	if (!s.isDirectory()) return;
	fs.chmodSync(dir, s.mode | 0o200);
	for (const n of fs.readdirSync(dir)) open(path.join(dir, n));
}

function world(t, names = ['rules', 'skillset']) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'config-repos-'));
	t.after(() => { open(base); fs.rmSync(base, { recursive: true, force: true }); });
	const remotes = path.join(base, 'remotes'), root = path.join(base, 'pins'), skillsDir = path.join(base, 'home', '.claude', 'skills');
	const commit = (name, text, file = 'craft/lettering/SKILL.md') => {
		const remote = path.join(remotes, name);
		if (!fs.existsSync(remote)) { fs.mkdirSync(remote, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'main', remote]); }
		fs.mkdirSync(path.dirname(path.join(remote, file)), { recursive: true });
		fs.writeFileSync(path.join(remote, file), text);
		git(remote, 'add', '.'); git(remote, 'commit', '-q', '-m', text);
		return git(remote, 'rev-parse', 'HEAD');
	};
	const heads = Object.fromEntries(names.map(n => [n, commit(n, `${n} one\n`)]));
	const urlFor = address => pathToFileURL(path.join(remotes, address.split('/')[1])).href;
	const list = names.map(n => ({ address: `example/${n}` }));
	const update = (more = {}) => updateAll({ list, root, skillsDir, env, urlFor, retryMs: 1, ...more });
	const read = name => fs.readFileSync(path.join(root, name, 'craft', 'lettering', 'SKILL.md'), 'utf8');
	return { base, remotes, root, skillsDir, heads, commit, urlFor, list, update, read };
}
// git with the first `times` calls of one command failing.
const failing = (command, times) => {
	const seen = { left: times, calls: 0 };
	const run = (cmd, args, opts) => {
		if (args.includes(command)) { seen.calls++; if (seen.left-- > 0) return Promise.resolve({ code: 128, stdout: '', stderr: '' }); }
		return exec(cmd, args, opts);
	};
	return { run, seen };
};

test('the list is checked, and unset is off', () => {
	assert.deepEqual(parseList(undefined), []);
	assert.deepEqual(parseList(' '), []);
	assert.deepEqual(parseList('[{"address":"example/rules","needs":["design"]}]'), [{ address: 'example/rules', name: 'rules', skills: [], needs: ['design'] }]);
	for (const [bad, words] of [['x', /not JSON/], ['{}', /not a JSON array/], [[{ address: 'rules' }], /owner\/name/], [[{ address: 'example/bin' }], /cannot be a folder/],
		[[{ address: 'a/rules' }, { address: 'b/Rules' }], /same name/], [[{ address: 'a/b', skills: ['../x'] }], /paths/], [[{ address: 'a/b', needs: 'design' }], /needs/], [[{ address: 'a/b', ref: 'x' }], /unknown field ref/]]) assert.throws(() => parseList(bad), words);
});

test('pushes of the list are checked, and a list that cannot be read allows no push', () => {
	const pushes = { branches: ['notes/'], notes: ['me/inbox'] };
	assert.deepEqual(pushRules(JSON.stringify([{ address: 'example/rules', pushes }, { address: 'example/other' }])), [{ address: 'example/rules', ...pushes }]);
	assert.deepEqual(pushRules('nonsense'), []);
	for (const bad of [{}, [], 'x', { branches: ['notes'] }, { branches: ['/'] }, { branches: ['../'] }, { notes: ['../x'] }, { notes: ['a/'] }, { notes: [] }, { main: ['x'] }])
		assert.throws(() => parseList([{ address: 'example/rules', pushes: bad }]), /pushes must hold/, JSON.stringify(bad));
});

test('every listed repository is a real, read-only folder with no remote, and its skills are linked', async t => {
	const w = world(t, ['rules', 'skillset']);
	w.list[1].skills = ['craft/lettering'];
	const got = await w.update();
	assert.deepEqual(got, { repos: { rules: { commit: w.heads.rules, current: true }, skillset: { commit: w.heads.skillset, current: true } } });
	const at = path.join(w.root, 'rules');
	assert.equal(fs.lstatSync(at).isDirectory(), true);
	assert.equal(git(at, 'remote'), '');
	for (const f of [at, path.join(at, 'craft', 'lettering', 'SKILL.md')]) assert.equal(fs.statSync(f).mode & 0o222, 0, f);
	assert.equal(fs.readlinkSync(path.join(w.skillsDir, 'lettering')), path.join(w.root, 'skillset', 'craft', 'lettering'));
	assert.equal(fs.readFileSync(path.join(w.skillsDir, 'lettering', 'SKILL.md'), 'utf8'), 'skillset one\n');
	assert.equal(git(at, 'archive', 'HEAD', '-o', path.join(w.base, 'a.tar')), '');
});

test('a third repository added to the list installs and updates like the others', async t => {
	const w = world(t, ['rules', 'skillset']);
	await w.update();
	const head = w.commit('third', 'third one\n');
	w.list.push({ address: 'example/third' });
	assert.deepEqual((await w.update()).repos.third, { commit: head, current: true });
	const next = w.commit('third', 'third two\n');
	assert.deepEqual((await w.update()).repos.third, { commit: next, current: true });
	assert.equal(w.read('third'), 'third two\n');
	assert.deepEqual(fs.readdirSync(w.root).sort(), ['rules', 'skillset', 'third']);
});

test('a download or a look that fails once is tried once more', async t => {
	for (const command of ['ls-remote', 'clone']) {
		const w = world(t, ['rules']);
		const { run, seen } = failing(command, 1);
		assert.deepEqual((await w.update({ run })).repos.rules, { commit: w.heads.rules, current: true });
		assert.equal(seen.calls, 2);
	}
});

test('two failures keep the older files and say why, and the next call tries again from the beginning', async t => {
	const w = world(t, ['rules']);
	await w.update();
	const next = w.commit('rules', 'rules two\n');
	const { run, seen } = failing('clone', 2);
	const got = (await w.update({ run })).repos.rules;
	assert.equal(seen.calls, 2, 'exactly one retry');
	assert.deepEqual([got.commit, got.current], [w.heads.rules, false]);
	assert.match(got.why, /clone failed/);
	assert.equal(w.read('rules'), 'rules one\n');
	assert.deepEqual((await w.update({ run })).repos.rules, { commit: next, current: true });
});

test('a skill that is not in the repository makes it not current', async t => {
	const w = world(t, ['rules']);
	w.list[0].skills = ['craft/missing'];
	const got = (await w.update()).repos.rules;
	assert.equal(got.current, false);
	assert.match(got.why, /craft\/missing/);
});

test('an update on a Mac leaves the other folders alone, and replaces a read-only copy or a link with a real folder', async t => {
	const w = world(t, ['rules', 'skillset']);
	for (const d of ['bin', 'logs', 'poolshark']) fs.mkdirSync(path.join(w.root, d), { recursive: true });
	fs.writeFileSync(path.join(w.root, 'pins.json'), '{}');
	fs.writeFileSync(path.join(w.root, 'poolshark', 'f'), 'kept');
	// An older copy of the first, read only; a link in the place of the second.
	fs.mkdirSync(path.join(w.root, 'rules', 'old'), { recursive: true });
	fs.writeFileSync(path.join(w.root, 'rules', 'old', 'f'), 'old');
	fs.chmodSync(path.join(w.root, 'rules', 'old'), 0o555); fs.chmodSync(path.join(w.root, 'rules'), 0o555);
	const elsewhere = path.join(w.base, 'elsewhere');
	fs.mkdirSync(elsewhere); fs.writeFileSync(path.join(elsewhere, 'mine'), 'mine');
	fs.symlinkSync(elsewhere, path.join(w.root, 'skillset'));
	const got = await w.update({ skillsDir: undefined });
	assert.deepEqual(Object.values(got.repos).map(r => r.current), [true, true]);
	assert.equal(fs.lstatSync(path.join(w.root, 'skillset')).isDirectory(), true);
	assert.equal(fs.readFileSync(path.join(elsewhere, 'mine'), 'utf8'), 'mine');
	assert.equal(fs.readFileSync(path.join(w.root, 'poolshark', 'f'), 'utf8'), 'kept');
	assert.deepEqual(fs.readdirSync(w.root).sort(), ['bin', 'logs', 'pins.json', 'poolshark', 'rules', 'skillset']);
	assert.equal(fs.existsSync(w.skillsDir), false);
});

test('the lock of a process that has gone is taken over, and a live one is waited for', async t => {
	const w = world(t, ['rules']);
	const lock = path.join(w.root, '.config-repos.lock');
	fs.mkdirSync(lock, { recursive: true });
	fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
	assert.match((await w.update({ lockMs: 50 })).repos.rules.why, /holds the lock/);
	fs.writeFileSync(path.join(lock, 'pid'), '999999999');
	assert.equal((await w.update({ lockMs: 50 })).repos.rules.current, true);
	assert.equal(fs.existsSync(lock), false);
});

test('the token is in git\'s environment only, never in an argument', async t => {
	const w = world(t, ['rules']);
	const calls = [];
	await w.update({ token: 'tok-value-1234', run: (cmd, args, opts) => { calls.push({ args, env: opts.env }); return exec(cmd, args, opts); } });
	assert.ok(calls.length > 2);
	for (const c of calls) { assert.ok(!c.args.some(a => a.includes('tok-value-1234'))); assert.equal(c.env.GH_TOKEN, 'tok-value-1234'); }
});

// A socket path is short on every system.
const socketIn = t => { const d = fs.mkdtempSync('/tmp/cr-'); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return path.join(d, 's'); };

test('the helper installs at its start and updates at each connection, taking nothing from it', async t => {
	const w = world(t, ['rules']);
	const socketPath = socketIn(t);
	const helper = serveHelper({ socketPath, update: maySwap => w.update({ maySwap }) });
	t.after(() => helper.close());
	await helper.listening; await helper.first;
	assert.equal(w.read('rules'), 'rules one\n');
	const next = w.commit('rules', 'rules two\n');
	assert.deepEqual(await askHelper({ socketPath }), { repos: { rules: { commit: next, current: true } } });
});

test('a helper that is gone or silent fails the ask in bounded time', async t => {
	const socketPath = socketIn(t);
	await assert.rejects(askHelper({ socketPath, askMs: 2000 }), /not there/);
	const silent = net.createServer(() => {});
	await new Promise(r => silent.listen(socketPath, r));
	t.after(() => silent.close());
	await assert.rejects(askHelper({ socketPath, askMs: 50 }), /in time/);
	const receiver = receiverRepos({ text: '[{"address":"example/rules","needs":["design"]}]', mac: false, env, socketPath, askMs: 50 });
	const state = await receiver.before(false);
	assert.equal(state.rules.current, false);
	assert.deepEqual(receiver.behind('design', state), ['rules']);
});

test('nothing is swapped for an asker that has gone', async t => {
	const w = world(t, ['rules']);
	await w.update();
	w.commit('rules', 'rules two\n');
	const got = (await w.update({ maySwap: () => false })).repos.rules;
	assert.deepEqual([got.commit, got.current], [w.heads.rules, false]);
	assert.equal(w.read('rules'), 'rules one\n');
});

// The receiver with a Linux cell's helper, and a stand-in for `poolshark run` that gives back the file a job reads.
async function cell(t, { mac = false, startMs } = {}) {
	const w = world(t, ['rules', 'skillset']);
	const list = [{ address: 'example/rules' }, { address: 'example/skillset', needs: ['design'] }];
	const text = JSON.stringify(list);
	const socketPath = socketIn(t);
	const down = { on: false, hang: false };
	const hung = [];
	t.after(() => hung.forEach(release => release({ code: 128, stdout: '', stderr: '' })));
	const update = o => updateAll({ ...o, urlFor: w.urlFor, retryMs: 1, run: (cmd, args, opts) => {
		if (down.hang && args.includes('ls-remote')) return new Promise(release => hung.push(release));
		return down.on && args.includes('clone') && args.some(a => a.endsWith('/skillset')) ? Promise.resolve({ code: 128, stdout: '', stderr: '' }) : exec(cmd, args, opts);
	} });
	if (!mac) {
		const helper = serveHelper({ socketPath, update: maySwap => update({ list, root: w.root, env, maySwap }) });
		t.after(() => helper.close());
		await helper.listening;
	}
	const pins = receiverRepos({ text, mac, env, root: w.root, socketPath, update });
	await pins.start();
	t.after(() => pins.stop());
	const fake = path.join(w.base, 'fake.cjs');
	// `hold` waits for the file `go`, then reads what it has at that moment.
	fs.writeFileSync(fake, `const fs = require('fs'); const prompt = fs.readFileSync(0, 'utf8');
const read = () => process.stdout.write(JSON.stringify({ result: fs.readFileSync(${JSON.stringify(path.join(w.root, 'rules', 'craft', 'lettering', 'SKILL.md'))}, 'utf8') }));
if (prompt !== 'hold') read(); else { const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(w.base, 'go'))})) { clearInterval(wait); read(); } }, 20); }`);
	const service = createService({ config: { stateDir: path.join(w.base, 'state'), scratch: path.join(w.base, 'scratch'), slots: 4 }, token: 'service-token', env, command: [process.execPath, fake], pins, holdMs: 2000, killGraceMs: 200, ...(startMs && { startMs, updateLeastMs: 100 }), sheet: () => ({ os: 'linux' }) });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${service.server.address().port}`;
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); });
	const call = async (route, body) => {
		const r = await fetch(url + route, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer service-token' }, body: body && JSON.stringify(body) });
		return { status: r.status, json: await r.json() };
	};
	const run = (prompt, more = {}) => call('/run', { kind: 'judgment', prompt, detach: true, ...more });
	const result = async id => { for (;;) { const r = await call(`/jobs/${id}?hold=2`); if (r.status !== 202) return r.json.result; } };
	return { ...w, url, call, run, result, down, go: () => fs.writeFileSync(path.join(w.base, 'go'), '') };
}

test('a new commit reaches the next job, and a running job keeps its files', async t => {
	const s = await cell(t);
	s.commit('rules', 'rules two\n');
	const first = await s.run('now');
	assert.equal(await s.result(first.json.jobId), 'rules two\n');
	const running = await s.run('hold');
	s.commit('rules', 'rules three\n');
	// Two arrive while one runs: neither swaps.
	const beside = await Promise.all([s.run('now'), s.run('now')]);
	for (const b of beside) assert.equal(await s.result(b.json.jobId), 'rules two\n');
	s.go();
	assert.equal(await s.result(running.json.jobId), 'rules two\n');
	assert.equal(await s.result((await s.run('now')).json.jobId), 'rules three\n');
});

test('a Mac swaps under a running job, so the next job has the new commit', async t => {
	const s = await cell(t, { mac: true });
	const running = await s.run('hold');
	s.commit('rules', 'rules two\n');
	assert.equal(await s.result((await s.run('now')).json.jobId), 'rules two\n');
	s.go();
	await s.result(running.json.jobId);
});

test('a design job is refused while a repository it needs is not current; a plain job runs on the older files', async t => {
	const s = await cell(t);
	s.down.on = true;
	s.commit('skillset', 'skillset two\n');
	const refused = await s.run('now', { needs: 'design' });
	assert.equal(refused.status, 503);
	assert.equal(refused.json.code, 'config-behind');
	assert.match(refused.json.error, /^config-behind: .*skillset/);
	const plain = await s.run('now');
	assert.equal(plain.status, 202);
	await s.result(plain.json.jobId);
	const health = await s.call('/health');
	assert.equal(health.status, 200);
	s.down.on = false;
	assert.equal((await s.run('now', { needs: 'design' })).status, 202);
});

test('a design job is refused only for a repository it needs', async t => {
	const s = await cell(t);
	// The repository design does not need is gone: design still runs.
	fs.renameSync(path.join(s.remotes, 'rules'), path.join(s.remotes, 'rules.gone'));
	assert.equal((await s.run('now', { needs: 'design' })).status, 202);
	assert.equal((await s.run('now', { needs: 7 })).status, 400);
});

test('while a job runs, a design job is judged on whether main has moved', async t => {
	const s = await cell(t);
	const running = await s.run('hold');
	assert.equal((await s.run('now', { needs: 'design' })).status, 202);
	s.commit('skillset', 'skillset two\n');
	assert.equal((await s.run('now', { needs: 'design' })).json.code, 'config-behind');
	s.go();
	await s.result(running.json.jobId);
});

test('/health shows commits by place and no name; /sheet shows them by name; with no list neither has config', async t => {
	const s = await cell(t);
	const health = (await s.call('/health')).json.config;
	assert.deepEqual(health, { 1: { commit: s.heads.rules, current: true }, 2: { commit: s.heads.skillset, current: true } });
	assert.deepEqual((await s.call('/sheet')).json.config, { rules: { commit: s.heads.rules, current: true }, skillset: { commit: s.heads.skillset, current: true } });
	assert.equal(receiverRepos({ text: '', mac: false, env }), null);
	const off = createService({ config: { stateDir: path.join(s.base, 'off'), scratch: s.base, slots: 1 }, token: 't' });
	await new Promise(r => off.server.listen(0, '127.0.0.1', r));
	t.after(() => off.close());
	assert.equal('config' in await (await fetch(`http://127.0.0.1:${off.server.address().port}/health`)).json(), false);
});

test('the client sends --needs in the body and its sheet shows config', async () => {
	const bodies = [];
	const fetchImpl = async (url, opts) => {
		const route = new URL(url).pathname;
		if (opts.body) bodies.push(JSON.parse(opts.body));
		const body = route === '/version' ? { cell: 5 } : route === '/sheet' ? { os: 'linux', minutes: 1, browser: false, board: false, rewrite: false, vault: false, build: 'x', config: { rules: { commit: null, current: false } } } : { ok: false, error: 'config-behind: no' };
		const text = JSON.stringify(body);
		return { status: route === '/run' ? 503 : 200, text: async () => text, headers: new Headers() };
	};
	const out = [], deps = { env: { CELL_TOKEN: 't', CELL_STATE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cr-client-')) }, fetch: fetchImpl, stdin: async () => 'do it', stdout: s => out.push(s), stderr: s => out.push(s) };
	const code = await client(['run', '--kind', 'judgment', '--repo', 'app', '--branch', 'b', '--needs', 'design', '--host', 'http://127.0.0.1:9'], deps);
	assert.equal(code, 3);
	assert.equal(bodies[0].needs, 'design');
	assert.match(out.join(''), /config-behind/);
	out.length = 0;
	assert.equal(await client(['sheet', '--host', 'http://127.0.0.1:9'], deps), 0);
	assert.deepEqual(JSON.parse(out.join('')).config, { rules: { commit: null, current: false } });
	fs.rmSync(deps.env.CELL_STATE_DIR, { recursive: true, force: true });
});

test('a Mac\'s setting configRepos is checked and reaches the service as CELL_CONFIG_REPOS', async t => {
	const base = { connectHost: 'http://keys.invalid', vault: 'v' };
	assert.throws(() => checkSettings({ ...base, keychainService: 'k', configRepos: [{ address: 'x' }] }), /owner\/name/);
	assert.throws(() => checkSettings({ ...base, keychainService: 'k', configRepos: '[{"address":"example/rules"}]' }), /must be a list/);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-mac-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const configRepos = [{ address: 'example/rules' }];
	fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(checkSettings({ connectHost: 'http://keys.invalid', vault: 'v', keychainService: 'k', configRepos })));
	fs.writeFileSync(path.join(root, 'tools.json'), '{}');
	const fetchImpl = async url => ({ ok: true, json: async () => (/items\?/.test(url) ? [{ id: 'i' }] : { fields: [{ id: 'credential', value: 'v' }] }) });
	const got = await serviceEnv({ root, version: root, env: { HOME: root, CELL_CONFIG_REPOS: 'stale' }, run: async () => ({ code: 0, stdout: 'connect-value' }), fetchImpl });
	assert.deepEqual(JSON.parse(got.CELL_CONFIG_REPOS), configRepos);
});

test('the root step starts only with a list, takes the token on its input, and the image keeps the copies from the jobs', () => {
	const start = fs.readFileSync(new URL('../cell/receiver/start.sh', import.meta.url), 'utf8').split('\n').filter(l => l && !l.startsWith('#'));
	const step = start.find(l => l.includes('config-repos.mjs'));
	assert.match(step, /printf '%s' "\$GH_TOKEN" \| env -i PATH="\$PATH" HOME=\/root CELL_CONFIG_REPOS="\$CELL_CONFIG_REPOS" node cell\/receiver\/config-repos\.mjs &/);
	assert.equal((step.match(/GH_TOKEN/g) ?? []).length, 1);
	assert.ok(start.indexOf(step) < start.findIndex(l => l.startsWith('exec setpriv')));
	const docker = fs.readFileSync(new URL('../cell/Dockerfile', import.meta.url), 'utf8');
	// ~/.claude is root's and sticky like the skills folder in it, so a job cannot rename either.
	assert.match(docker, /chown root:node \/home\/node\/\.outcome-factory \/home\/node\/\.claude \/home\/node\/\.claude\/skills && chmod 1775 \/home\/node\/\.outcome-factory \/home\/node\/\.claude \/home\/node\/\.claude\/skills/);
	assert.doesNotMatch(docker, /chown node:node \/home\/node\/\.claude/);
	assert.match(docker, /git config --system --add safe\.directory '\/home\/node\/\.outcome-factory\/pins\/\*'/);
});

test('two jobs that arrive at once take turns, so only the first is idle and may swap', async t => {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-turns-'));
	const busy = [];
	const pins = { before: async b => { busy.push(b); await new Promise(r => setTimeout(r, 50)); return {}; }, behind: () => [], health: () => ({}), sheet: () => ({}) };
	const service = createService({ config: { stateDir: path.join(base, 'state'), scratch: base, slots: 2 }, token: 't', env, command: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'], pins, killGraceMs: 200 });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); fs.rmSync(base, { recursive: true, force: true }); });
	const run = () => fetch(`http://127.0.0.1:${service.server.address().port}/run`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ kind: 'judgment', prompt: 'x', detach: true }) });
	await Promise.all([run(), run()]);
	assert.deepEqual(busy, [false, true]);
});

test('what a job left at a skill name is set aside and not opened', async t => {
	const w = world(t, ['rules']);
	w.list[0].skills = ['craft/lettering'];
	const left = path.join(w.skillsDir, 'lettering', 'f');
	fs.mkdirSync(path.dirname(left), { recursive: true });
	fs.writeFileSync(left, 'left', { mode: 0o444 });
	assert.equal((await w.update()).repos.rules.current, true);
	assert.equal(fs.readlinkSync(path.join(w.skillsDir, 'lettering')), path.join(w.root, 'rules', 'craft', 'lettering'));
	const aside = fs.readdirSync(w.skillsDir).find(n => n.startsWith('.lettering.aside-'));
	assert.equal(fs.statSync(path.join(w.skillsDir, aside, 'f')).mode & 0o222, 0, 'its mode was not changed');
});

test('a download slower than the ask waits is kept, and a later ask installs it without a second one', async t => {
	const w = world(t, ['rules']);
	await w.update();
	const next = w.commit('rules', 'rules two\n');
	let clones = 0, done;
	const run = async (cmd, args, opts) => {
		if (args.includes('clone')) { clones++; await new Promise(r => setTimeout(r, 500)); }
		return exec(cmd, args, opts);
	};
	const socketPath = socketIn(t);
	// The first update at the helper's start does nothing here: the asks are the ones under test.
	let first = true;
	const helper = serveHelper({ socketPath, update: maySwap => (first ? ((first = false), {}) : (done = w.update({ maySwap, run }))) });
	t.after(() => helper.close());
	await helper.listening; await helper.first;
	await assert.rejects(askHelper({ socketPath, askMs: 150 }), /in time/);
	await done;
	assert.equal(w.read('rules'), 'rules one\n', 'nothing is swapped for the asker that left');
	assert.deepEqual((await askHelper({ socketPath, askMs: 400 })).repos.rules, { commit: next, current: true });
	assert.equal(clones, 1);
});

test('a start waits for the copies less than the client waits for an answer', () => {
	const src = f => fs.readFileSync(new URL(`../cell/${f}`, import.meta.url), 'utf8');
	const client_ = Number(/REQUEST_MS = ([\d_]+)/.exec(src('client.mjs'))[1].replace(/_/g, ''));
	const slot = Number(/HOLD_MAX_MS = ([\d_]+)/.exec(src('receiver/index.mjs'))?.[1].replace(/_/g, ''));
	assert.ok(START_MS < client_ && slot + UPDATE_LEAST_MS < client_);
});

for (const mac of [false, true]) {
	test(`when git hangs, a plain job is still taken in time and a design job is refused (${mac ? 'Mac' : 'Linux cell'})`, async t => {
		const s = await cell(t, { mac, startMs: 400 });
		if (mac) await s.result((await s.run('now')).json.jobId);
		s.down.hang = true;
		const began = Date.now();
		const [a, b, design] = await Promise.all([s.run('now'), s.run('now'), s.run('now', { needs: 'design' })]);
		assert.ok(Date.now() - began < 3000);
		assert.deepEqual([a.status, b.status], [202, 202]);
		assert.equal(design.json.code, 'config-behind');
		assert.equal(await s.result(a.json.jobId), 'rules one\n');
		await s.result(b.json.jobId);
	});
}
