// The helpers of one job (cell/receiver/fan.mjs), alone with a stand-in start, through the job service with a fake account picker,
// and from the client.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFan, fanFault } from '../cell/receiver/fan.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { main } from '../cell/client.mjs';
import { findChrome } from '../cell/receiver/capture.mjs';
import { reviewPlan } from '../src/design-lanes.mjs';

const tmp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'of-fan-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const node = (id, more = {}) => ({ id, prompt: `do ${id}`, ...more });
const wait = ms => new Promise(r => setTimeout(r, ms));
// A stand-in start: `does(node, prompt, opts)` gives the answer, else the helper ends well at once.
function fanOf(t, fan, does = () => null, more = {}) {
	const calls = [];
	const f = createFan({ fan, cwd: more.cwd ?? tmp(t), start: async (n, prompt, opts) => { calls.push({ id: n.id, prompt }); return (await does(n, prompt, opts)) ?? { ok: true, text: `answer of ${n.id}` }; }, ...more });
	return { ...f, calls, ids: () => calls.map(c => c.id), state: id => f.list().find(x => x.id === id).state };
}

test('a fan that cannot be run says why', () => {
	const bad = [null, { nodes: [] }, { nodes: [node('main')] }, { nodes: [node('a'), node('a')] }, { nodes: [node('A b')] }, { nodes: [{ id: 'a', prompt: ' ' }] },
		{ nodes: [node('a', { minutes: 121 })] }, { nodes: [node('a', { model: '-x' })] }, { nodes: [node('a')], at: 33 }, { nodes: [node('a', { after: ['b'] })] },
		{ nodes: [node('a')], mainAfter: ['b'] }, { nodes: [node('a', { after: ['b'] }), node('b', { after: ['a'] })] }, { nodes: [node('a', { after: ['main'] })], mainAfter: ['a'] },
		{ nodes: Array.from({ length: 601 }, (_, i) => node(`n${i}`)) }, ...['../x', '/x', '', '.', '.git', '.git/config', 'a/../../x'].map(k => ({ nodes: [node('a', { keeps: [k] })] }))];
	for (const fan of bad) assert.equal(typeof fanFault(fan), 'string', JSON.stringify(fan)?.slice(0, 80));
	assert.equal(fanFault({ at: 2, scope: 'run', nodes: [node('draw:home', { keeps: ['.report/design/home'] }), node('j', { after: ['main'] })] }), null);
});

test('the cap on helpers at once, their order, and the answers they are given', async t => {
	let now = 0, most = 0;
	const fan = { at: 2, nodes: [node('a'), node('b'), node('c'), node('join', { after: ['b', 'a'] }), node('last', { after: ['main'] })] };
	const f = fanOf(t, fan, async n => { most = Math.max(most, ++now); await wait(20); now--; return n.id === 'a' ? { ok: true, text: 'x'.repeat(7000) } : null; });
	const first = await f.before();
	assert.equal(most, 2);
	assert.equal(f.calls.find(c => c.id === 'join').prompt, `do join\n\nAnswers of the helpers before you:\n--- b\nanswer of b\n--- a\n${'x'.repeat(6000)}`);
	assert.ok(!f.ids().includes('last'));
	assert.match(first.text, /^The helpers the engine started for this step, and their answers:\n--- a\nx+\n--- b\nanswer of b\n--- c\nanswer of c\n--- join\nanswer of join$/);
	assert.deepEqual(await f.after('main says'), { ok: true });
	assert.equal(f.calls.at(-1).prompt, 'do last\n\nAnswers of the helpers before you:\n--- main\nmain says');
	assert.deepEqual(f.list().map(x => x.state), Array(5).fill('done'));
	assert.deepEqual((await fanOf(t, { nodes: [node('o', { optional: true })] }).before()), { ok: true, text: '' });
});

test('a required failure blocks main and names the helper; the others still run; a second try is made', async t => {
	const tries = {};
	const fan = { at: 1, nodes: [node('a'), node('b'), node('c', { after: ['a'] }), node('d', { after: ['b'] }), node('e')] };
	const f = fanOf(t, fan, n => { tries[n.id] = (tries[n.id] ?? 0) + 1; if (n.id === 'a') return { ok: false, reason: 'broke' }; if (n.id === 'b' && tries.b === 1) throw new Error('once'); return null; });
	assert.deepEqual(await f.before(), { ok: false, reason: 'required helper did not run: a (broke)' });
	assert.deepEqual([tries.a, tries.b, tries.c, tries.d, tries.e], [2, 2, undefined, 1, 1]);
	assert.deepEqual(f.list().map(x => x.state), ['failed', 'done', 'not started', 'done', 'done']);
});

test('an optional failure does not block; a failed required helper after main does', async t => {
	const fan = { nodes: [node('a', { optional: true }), node('b', { after: ['a'] }), node('z', { after: ['main'] })] };
	const f = fanOf(t, fan, n => (n.id === 'b' ? null : { ok: false, reason: 'no' }));
	assert.equal((await f.before()).ok, true);
	assert.equal(f.calls.find(c => c.id === 'b').prompt, 'do b\n\nAnswers of the helpers before you:\n--- a\nnot run: no');
	assert.deepEqual(await f.after('x'), { ok: false, reason: 'required helper did not run: z (no)' });
});

test('no room is waited out and is no failed try, until the longest wait', async t => {
	const slept = [], said = [];
	let asked = 0;
	const f = fanOf(t, { nodes: [node('a')] }, () => (++asked < 4 ? { ok: false, noRoom: true, reason: 'no room' } : asked === 4 ? { ok: false, reason: 'once' } : null), { sleep: async ms => { slept.push(ms); }, roomWaitMs: 10, roomMaxMs: 100, say: l => said.push(l) });
	assert.equal((await f.before()).ok, true);
	assert.deepEqual([asked, slept], [5, [10, 10, 10]]);
	assert.equal(said.filter(l => l === 'helper a started').length, 2);
	const full = fanOf(t, { nodes: [node('a')] }, () => ({ ok: false, noRoom: true, reason: 'no account has room' }), { sleep: async () => {}, roomWaitMs: 10, roomMaxMs: 20 });
	assert.deepEqual(await full.before(), { ok: false, reason: 'required helper did not run: a (no account has room)' });
	assert.equal(full.calls.length, 3);
});

test('the time limit stops a helper, also one that does not end', async t => {
	let stopped = 0;
	const f = fanOf(t, { nodes: [node('a', { minutes: 1 }), node('b', { minutes: 1 })] }, (n, p, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => { stopped++; if (n.id === 'a') resolve({ ok: true, text: 'late' }); })), { minuteMs: 20, graceMs: 20 });
	assert.deepEqual(await f.before(), { ok: false, reason: 'required helper did not run: a (timed out after 1 min), b (timed out after 1 min)' });
	assert.equal(stopped, 4);
	assert.equal(f.state('b'), 'timed out');
});

test('an abort stops what runs and starts nothing more', async t => {
	const ac = new AbortController();
	const f = fanOf(t, { at: 1, nodes: [node('a'), node('b'), node('c', { after: ['a'] })] }, (n, p, { signal }) => new Promise(resolve => { signal.addEventListener('abort', () => resolve({ ok: false, reason: 'aborted' })); setImmediate(() => ac.abort()); }), { signal: ac.signal });
	assert.deepEqual(await f.before(), { ok: false, reason: 'aborted' });
	assert.deepEqual(await f.after('x'), { ok: false, reason: 'aborted' });
	assert.deepEqual([f.ids(), f.list().map(x => x.state)], [['a'], ['failed', 'not started', 'not started']]);
});

test('a finished helper is kept with its files; a changed prompt runs again; no link leaves the checkout', async t => {
	const store = tmp(t), outside = tmp(t);
	fs.writeFileSync(path.join(outside, 'secret'), 's');
	const fan = { scope: 'run', nodes: [node('a', { keeps: ['out', 'gone', 'away'] })] };
	const draw = cwd => () => { fs.mkdirSync(path.join(cwd, 'out')); fs.writeFileSync(path.join(cwd, 'out', 'f'), 'drawn'); fs.symlinkSync(outside, path.join(cwd, 'out', 'link')); fs.symlinkSync(outside, path.join(cwd, 'away')); };
	const one = tmp(t);
	await fanOf(t, fan, draw(one), { store, cwd: one }).before();
	const two = tmp(t), again = fanOf(t, fan, () => null, { store, cwd: two });
	assert.match((await again.before()).text, /--- a\nanswer of a$/);
	assert.deepEqual([again.calls, again.state('a')], [[], 'kept']);
	assert.equal(fs.readFileSync(path.join(two, 'out', 'f'), 'utf8'), 'drawn');
	assert.deepEqual(fs.readdirSync(path.join(two, 'out')), ['f']);
	assert.ok(!fs.existsSync(path.join(two, 'away')));
	// A file that is there is left alone.
	fs.writeFileSync(path.join(two, 'out', 'f'), 'mine');
	await fanOf(t, fan, () => null, { store, cwd: two }).before();
	assert.equal(fs.readFileSync(path.join(two, 'out', 'f'), 'utf8'), 'mine');
	const changed = fanOf(t, { scope: 'run', nodes: [node('a', { prompt: 'other' })] }, () => null, { store });
	await changed.before();
	assert.deepEqual(changed.ids(), ['a']);
	// Old entries go; a store that cannot be used loses the keeping only.
	const old = fanOf(t, fan, () => null, { store, now: () => Date.now() + 15 * 86_400_000 });
	assert.deepEqual(fs.readdirSync(store), []);
	await old.before();
	const file = path.join(outside, 'secret');
	assert.equal((await fanOf(t, fan, () => null, { store: file }).before()).ok, true);
});

// Plays `poolshark run`: the first line of the prompt says what it does.
const TOKEN = 'service-token-for-tests';
const FAKE = `
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8').replace(/^brief\\n/, ''), [word, arg] = input.split('\\n')[0].split(' ');
const done = result => process.stdout.write(JSON.stringify({ result, lane: 'pool', account: 1 }));
if (word === 'meet') {
	fs.writeFileSync(process.env.TMPDIR + '/met-' + process.pid, '');
	const look = setInterval(() => { if (fs.readdirSync(process.env.TMPDIR).filter(f => f.startsWith('met-')).length >= Number(arg)) { clearInterval(look); done('met'); } }, 20);
}
else if (word === 'full') { process.stdout.write(JSON.stringify({ reason: 'no account has room' })); process.exitCode = 3; }
else if (word === 'fail') { process.stdout.write(JSON.stringify({ reason: 'broke' })); process.exitCode = 1; }
else if (word === 'draw') { fs.mkdirSync('.report/design', { recursive: true }); fs.writeFileSync('.report/design/' + arg + '.png', arg + Math.random()); done('drawn'); }
else if (word === 'env') done('capture=' + process.env.OF_CAPTURE + ' since=' + (Number(process.env.OF_CAPTURE_SINCE) > 0));
else if (word === 'sleep') setInterval(() => {}, 1000);
else done(input);
`;

async function start(t, { work, env = {} } = {}) {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, 'fake.cjs'), FAKE);
	const cwd = work ?? path.join(dir, 'work');
	fs.mkdirSync(cwd, { recursive: true });
	const checkouts = { prepare: async () => ({ dir: cwd, env: {}, brief: 'brief\n', finish: async () => ({}) }) };
	const config = { stateDir: path.join(dir, 'state'), scratch: path.join(dir, 'scratch'), slots: 1, service: { repos: { app: 'acme/app' } } };
	const service = createService({ config, token: TOKEN, checkouts, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, ...env }, command: [process.execPath, path.join(dir, 'fake.cjs')], killGraceMs: 200 });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${service.server.address().port}`;
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); });
	const call = async (route, body) => {
		const r = await fetch(url + route, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, json: await r.json() };
	};
	const job = (prompt, fan, more = {}) => call('/run', { protocol: 1, kind: 'judgment', prompt, repo: 'app', branch: 'work', fan, ...more });
	return { dir, url, cwd, call, job };
}

test('the service says it takes helpers, refuses a bad fan, and runs independent helpers all at once before main', async t => {
	const s = await start(t);
	assert.equal((await s.call('/version')).json.fan, true);
	const bad = await s.job('x', { nodes: [] });
	assert.deepEqual([bad.status, /fan\.nodes/.test(bad.json.error)], [400, true]);
	assert.equal((await s.call('/run', { kind: 'judgment', prompt: 'x', fan: { nodes: [node('a')] } })).status, 400);
	const nodes = ['a', 'b', 'c'].map(id => ({ id, prompt: 'meet 3' }));
	const { json } = await s.job('join', { nodes: [...nodes, { id: 'z', prompt: 'echo', after: ['main'] }] }, { steps: true });
	assert.equal(json.exitCode, 0);
	assert.equal(json.result, 'join\n\nThe helpers the engine started for this step, and their answers:\n--- a\nmet\n--- b\nmet\n--- c\nmet');
	assert.deepEqual(json.helpers.map(h => [h.id, h.state]), [['a', 'done'], ['b', 'done'], ['c', 'done'], ['z', 'done']]);
	assert.ok(json.steps.includes('helper a started'));
});

test('through the service the helpers and the main agent get the path of the capture, a job without helpers does not', async t => {
	const s = await start(t);
	const want = `capture=${fileURLToPath(new URL('../cell/receiver/capture.mjs', import.meta.url))} since=true`;
	const helper = await s.job('join', { nodes: [{ id: 'a', prompt: 'env' }] });
	assert.equal(helper.json.result, `join\n\nThe helpers the engine started for this step, and their answers:\n--- a\n${want}`);
	assert.equal((await s.job('env', { nodes: [{ id: 'a', prompt: 'echo' }] })).json.result, want);
	assert.equal((await s.job('env', undefined)).json.result, 'capture=undefined since=false');
});

test('through the service a required helper that failed keeps main from starting; a cancel ends the helpers', async t => {
	const s = await start(t);
	const { json } = await s.job('join', { nodes: [{ id: 'a', prompt: 'fail' }] });
	assert.deepEqual([json.exitCode, json.result, json.reason, json.helpers[0].state], [1, '', 'required helper did not run: a (broke)', 'failed']);
	const sent = await s.job('join', { nodes: [{ id: 'a', prompt: 'sleep' }] }, { detach: true, jobId: 'aaaabbbbcccc' });
	assert.equal(sent.status, 202);
	await wait(300);
	assert.equal((await s.call('/jobs/aaaabbbbcccc/cancel', {})).json.state, 'cancelled');
	const end = await s.call('/jobs/aaaabbbbcccc?hold=5');
	assert.deepEqual([end.json.state, end.json.result], ['cancelled', '']);
});

test('the pictures come home in one commit that origin does not hold yet is amended, and a pushed one is left', async t => {
	const root = tmp(t), origin = path.join(root, 'origin.git'), work = path.join(root, 'work');
	const who = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' };
	const git = (...args) => String(execFileSync('git', args, { env: { ...process.env, ...who }, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
	git('init', '-q', '--bare', origin);
	git('clone', '-q', origin, work);
	fs.writeFileSync(path.join(work, '.gitignore'), '.report/\n');
	git('-C', work, 'add', '.gitignore');
	git('-C', work, 'commit', '-q', '-m', 'first');
	git('-C', work, 'push', '-q', 'origin', 'HEAD:work');
	const s = await start(t, { work });
	const draw = async name => (await s.job('join', { nodes: [{ id: name, prompt: `draw ${name}` }] }, { steps: true })).json;
	const log = () => git('-C', work, 'log', '--format=%s').split('\n');
	const files = () => git('-C', work, 'show', '--name-only', '--format=', 'HEAD').split('\n');
	assert.equal((await draw('home')).exitCode, 0);
	assert.deepEqual([log(), files()], [['of: pictures', 'first'], ['.report/design/home.png']]);
	await draw('more');
	assert.deepEqual([log(), files()], [['of: pictures', 'first'], ['.report/design/home.png', '.report/design/more.png']]);
	git('-C', work, 'push', '-q', 'origin', 'HEAD:work');
	const got = await draw('late');
	assert.deepEqual(log(), ['of: pictures', 'first']);
	assert.ok(got.steps.some(x => x.startsWith('the pictures were not committed')), JSON.stringify(got.steps));
	assert.equal(git('-C', work, 'diff', '--cached', '--name-only'), '');
});

test('the client sends the helpers, says them in the answer, and refuses an older service or a bad file', async t => {
	const dir = tmp(t), file = path.join(dir, 'fan.json'), fan = { nodes: [node('a')] };
	fs.writeFileSync(file, JSON.stringify(fan));
	const listed = [{ id: 'a', state: 'done', ms: 5 }];
	let says = true, exitCode = 0;
	const sent = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', c => { raw += c; });
		req.on('end', () => {
			if (req.method === 'POST') sent.push(JSON.parse(raw));
			const [status, json] = req.url === '/version' ? [200, { cell: 5, ...(says && { fan: true }) }] : req.method === 'POST' ? [202, { jobId: sent.at(-1).jobId }]
				: [200, { jobId: sent.at(-1).jobId, exitCode, result: 'ok', reason: 'no', helpers: listed }];
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(json));
		});
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const run = async (helpers, prompt = 'p') => {
		let err = '';
		const code = await main(['run', '--kind', 'judgment', '--repo', 'app', '--branch', 'work', '--host', `http://127.0.0.1:${server.address().port}`, '--helpers', helpers],
			{ env: { CELL_TOKEN: TOKEN, CELL_STATE_DIR: dir }, stdin: async () => prompt, stdout: () => {}, stderr: x => { err += x; }, sleep: async () => {} });
		return { code, err };
	};
	const good = await run(file);
	assert.deepEqual([good.code, sent[0].fan], [0, fan]);
	assert.ok(good.err.includes(`helpers ${JSON.stringify(listed)}`));
	exitCode = 1;
	const bad = await run(file);
	assert.deepEqual([bad.code, bad.err.split('helpers ').length], [1, 2]);
	const big = await run(file, 'x'.repeat(2 * 1024 * 1024));
	assert.deepEqual([big.code, /is over .* bytes/.test(big.err)], [2, true]);
	says = false;
	const old = await run(file);
	assert.deepEqual([old.code, /cannot start helpers yet/.test(old.err), sent.length], [2, true, 2]);
	assert.equal((await run(path.join(dir, 'none'))).code, 2);
	fs.writeFileSync(file, '{"nodes":[]}');
	assert.equal((await run(file)).code, 2);
});

const shoot = (id, more = {}) => ({ id, capture: { screens: [{ id: 's', states: [] }], widths: [390] }, ...more });

test('a capture is checked, has no prompt, runs three at a time and is never kept', async t => {
	assert.equal(fanFault({ nodes: [shoot('a'), shoot('b', { capture: { screens: [{ id: 's', states: ['no data', 'x_1-2'] }], widths: [200, 4000] } })] }), null);
	const bad = c => ({ nodes: [shoot('a', { capture: { screens: [{ id: 's' }], widths: [390], ...c } })] });
	for (const fan of [bad({ screens: [] }), bad({ screens: [{ id: '../x' }] }), bad({ screens: [{ id: 'shots' }] }), bad({ screens: [{ id: 's' }, { id: 's' }] }), bad({ screens: [{ id: 's', states: ['a&b'] }] }),
		bad({ screens: [{ id: 's', states: ['a', 'A'] }] }), bad({ screens: [{ id: 's', states: Array.from({ length: 13 }, (_, i) => `s${i}`) }] }), bad({ widths: [] }), bad({ widths: [199] }), bad({ widths: [1, 2, 3, 4, 5, 6, 7] }),
		{ nodes: [shoot('a', { prompt: 'x' })] }, { nodes: [shoot('a', { model: 'sonnet' })] }]) assert.equal(typeof fanFault(fan), 'string', JSON.stringify(fan));
	let now = 0, most = 0;
	const store = tmp(t), fan = { at: 8, nodes: ['a', 'b', 'c', 'd', 'e'].map(id => shoot(id)) };
	const does = async () => { most = Math.max(most, ++now); await wait(20); now--; return null; };
	await fanOf(t, fan, does, { store }).before();
	assert.equal(most, 3);
	const again = fanOf(t, fan, does, { store });
	await again.before();
	assert.equal(again.calls.length, 5);
	assert.deepEqual(fs.readdirSync(store), []);
	assert.equal(again.calls[0].prompt, '');
});

test('captures run through the service in a real Chrome, two screens', { skip: findChrome() ? false : 'no Chrome on this machine' }, async t => {
	const work = tmp(t), bin = tmp(t);
	for (const id of ['home', 'more']) {
		fs.mkdirSync(path.join(work, '.report', 'design', id), { recursive: true });
		fs.writeFileSync(path.join(work, '.report', 'design', id, 'index.html'), `<!doctype html><title>${id}</title><h1>${id}</h1>`);
	}
	// The job gets PATH and no HOME of this machine, so Chrome is found by name there.
	fs.writeFileSync(path.join(bin, 'chromium'), `#!/bin/sh\nexec "${findChrome()}" "$@"\n`, { mode: 0o755 });
	const s = await start(t, { work, env: { PATH: `${bin}:${process.env.PATH}`, CHROME: path.join(bin, 'chromium') } });
	const screens = ['home', 'more'].map(id => ({ id, name: id, what: id, states: [], kind: 'tool' }));
	const { json } = await s.job('join', reviewPlan({ screens, brief: {} }));
	assert.equal(json.exitCode, 0, json.reason);
	assert.deepEqual([...new Set(json.helpers.map(h => h.state))], ['done']);
	for (const id of ['home', 'more']) {
		const [shot] = fs.readdirSync(path.join(work, '.report', 'design', 'shots')).filter(n => n.startsWith(`${id}-`));
		assert.ok(json.result.includes(`"dir":".report/design/shots/${shot}"`), json.result.slice(0, 500));
		assert.ok(fs.existsSync(path.join(work, '.report', 'design', 'shots', shot, 'full-1500.png')));
	}
});
