// The cell's job service with fakes: a fake account picker (a small node program), fake checkouts and fake keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createService, jobKeys, redact, bodyError, validBranch } from '../cell/receiver/index.mjs';
import { creditSettings, poolTokenEnv } from '../cell/receiver/pool-credit.mjs';
import { poolConfig, slotLimits, handleStops, watchParent } from '../cell/receiver/main.mjs';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { exec, repoList, validAddress } from '../cell/receiver/lib.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';

const TOKEN = 'service-token-for-tests';
const SECRETS = { CELL_TOKEN: TOKEN, OP_CONNECT_TOKEN: 'op-connect-value', CELL_CLAUDE_TOKENS: 'login-value', CELL_SPILLPROOF_HASHES: 'hash-list-value', CELL_SPILLPROOF_LIST_COMMAND: 'list-command-value' };
// Plays `poolshark run`: what the prompt says it does; the hook runs as Claude Code would run it.
const FAKE = `
const fs = require('fs'), { spawnSync, spawn } = require('child_process');
const input = fs.readFileSync(0, 'utf8'), prompt = input.split('\\n').pop();
const hook = event => { const s = JSON.parse(fs.readFileSync(process.env.CELL_JOB_SETTINGS)); return spawnSync('sh', ['-c', s.hooks[event.hook_event_name][0].hooks[0].command], { input: JSON.stringify(event), encoding: 'utf8' }).stdout; };
const done = result => process.stdout.write(JSON.stringify({ result, lane: 'pool', account: 1, model_run: { main: 'm' } }));
const at = process.argv.indexOf('--resume'), resume = at < 0 ? null : process.argv[at + 1];
if (resume && prompt.startsWith('old ')) { process.stderr.write('unknown argument --resume\\n'); process.exit(2); }
else if (resume && prompt.startsWith('gone ')) { process.stdout.write(JSON.stringify({ reason: 'No conversation found', session_lost: true })); process.exitCode = 1; }
else if (resume && prompt.startsWith('limit ')) { process.stdout.write(JSON.stringify({ reason: 'no room' })); process.exitCode = 1; }
else if (prompt.includes('faults') || prompt.startsWith('whole ')) process.stdout.write(JSON.stringify({ result: JSON.stringify({ resume, input }), session_id: resume ?? 'bbbbbbbb-0000-4000-8000-000000000002' }));
else if (prompt === 'env') done(JSON.stringify(process.env));
else if (prompt === 'input') done(input);
else if (prompt === 'place') { const files = fs.readdirSync('.'); fs.writeFileSync('left-over', 'x'); done(JSON.stringify({ cwd: process.cwd(), files, args: process.argv.slice(2), env: process.env })); }
else if (prompt === 'spent') process.stdout.write(JSON.stringify({ result: 'r', model: 'claude-x', model_run: null, input_tokens: 12, output_tokens: 0, cache_read_input_tokens: null, total_cost_usd: 0.25 }));
else if (prompt === 'sleep') setInterval(() => {}, 1000);
else if (prompt === 'stubborn') { process.on('SIGTERM', () => {}); fs.writeFileSync(process.env.TMPDIR + '/pid', String(process.pid)); setInterval(() => {}, 1000); }
else if (prompt.startsWith('leave ')) {
	// As an agent's shell does it: a group of its own, a child in it, and a parent that ends.
	const code = "process.on('SIGTERM', () => {}); const c = require('child_process').spawn('sleep', ['300'], { stdio: 'ignore' }); require('fs').writeFileSync(process.argv[1], process.pid + ' ' + c.pid); setInterval(() => {}, 1000);";
	const file = process.env.TMPDIR + '/' + prompt.slice(6);
	spawn(process.execPath, ['-e', code, file], { detached: true, stdio: 'ignore' }).unref();
	const wait = setInterval(() => { if (fs.existsSync(file)) { clearInterval(wait); if (prompt === 'leave b') setInterval(() => {}, 1000); else done('left'); } }, 20);
}
else if (prompt === 'steps') {
	const transcript = process.env.TMPDIR + '/transcript';
	fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking\\nnow' }] } }) + '\\n');
	hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo ' + process.env.BUILD_KEY + ' ' + 'x'.repeat(500) }, transcript_path: transcript });
	const wait = setInterval(() => { const out = hook({ hook_event_name: 'PostToolUse' }); if (out) { clearInterval(wait); done(JSON.parse(out).hookSpecificOutput.additionalContext); } }, 50);
} else done('ok ' + prompt);
`;

async function start(t, over = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-'));
	const fake = path.join(dir, 'fake.cjs');
	fs.writeFileSync(fake, FAKE);
	const finished = [];
	const work = path.join(dir, 'work');
	fs.mkdirSync(work);
	const checkouts = {
		prepare: async ({ address }) => over.refuse ?? ({ dir: work, env: { FROM_CHECKOUT: address }, brief: 'brief\n', finish: async o => { finished.push(o); return over.finish?.(o) ?? {}; } }),
	};
	let loads = 0;
	// Every key of the vault, as ./keys.mjs all() gives it; CELL_TOKEN stands for a name that is never a key.
	const keys = { all: async () => { loads++; return Object.fromEntries(['BUILD_KEY', 'APP_KEY', 'CELL_TOKEN'].map(n => [n, `value-of-${n}`])); } };
	const env = { PATH: process.env.PATH, CARGO_TARGET_DIR: path.join(dir, 'builds'), HOME: dir, TMPDIR: dir, GH_TOKEN: 'gh-value', ...(over.retiring && { CELL_RETIRING_DIR: over.retiring }), ...SECRETS, ...over.env };
	const config = { stateDir: over.stateDir ?? path.join(dir, 'state'), scratch: path.join(dir, 'scratch'), slots: over.slots ?? 2, callSlots: over.callSlots, service: { repos: over.repos ?? { app: 'acme/app' } } };
	const service = createService({ config, token: TOKEN, checkouts, keys, env, command: [process.execPath, fake], cellVersion: '7.2.1', platform: over.platform ?? 'linux', poolshark: '0.10.6', spillproof: '0.3.0', holdMs: over.holdMs ?? 3000, killGraceMs: 200, ...(over.sendRecords && { sendRecords: over.sendRecords }), ...(over.browserJob && { browserJob: over.browserJob }) });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${service.server.address().port}`;
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const call = async (route, body, headers = {}) => {
		const r = await fetch(url + route, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'x-protocol-version': '1', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, headers: r.headers, json: await r.json() };
	};
	const run = (prompt, more = {}) => call('/run', { protocol: 1, kind: 'judgment', prompt, detach: true, ...more });
	const end = async id => { for (;;) { const r = await call(`/jobs/${id}?hold=2`); if (r.status !== 202) return r; } };
	return { dir, url, config, service, call, run, end, finished, loads: () => loads };
}

test('health and version need no token; every other route does', async t => {
	const s = await start(t);
	assert.deepEqual((await s.call('/version', undefined, { authorization: '' })).json, { cell: 7, version: '7.2.1', protocol: 1, callOptions: ['maxTokens', 'textOnly'], waits: true, fan: true });
	const health = await s.call('/health', undefined, { authorization: '' });
	assert.deepEqual([health.status, health.json], [200, { ok: true, draining: false, cell: 7, version: '7.2.1', poolshark: '0.10.6', spillproof: '0.3.0', slots: { limit: 2, inUse: 0 }, callSlots: null }]);
	const no = await s.call('/repos', undefined, { authorization: 'Bearer wrong' });
	assert.deepEqual([no.status, no.json.ok], [401, false]);
	assert.deepEqual((await s.call('/repos')).json, { repos: ['app'] });
	assert.deepEqual((await s.call('/room')).json, { room: true, slots: { limit: 2, inUse: 0 }, callSlots: null });
	assert.equal((await s.call('/repos', undefined, { 'x-protocol-version': '2' })).status, 426);
	assert.equal((await s.run('hi', {}, )).status, 202);
	assert.equal((await s.call('/run', { kind: 'judgment', prompt: 'p', detach: true }, { 'x-cell-version': '99' })).status, 202);
});

test('a job runs detached or held, and its answer is kept', async t => {
	const s = await start(t);
	const sent = await s.run('one');
	const got = await s.end(sent.json.jobId);
	assert.deepEqual(got.json, { jobId: sent.json.jobId, lane: 'pool', account: 1, exitCode: 0, result: 'ok one', model: { main: 'm' } });
	assert.equal((await s.call('/run', { kind: 'judgment', prompt: 'two' })).json.result, 'ok two');
	assert.equal((await s.call('/jobs/0123456789ab')).status, 404);
	// The caller's own id: the same job sent again after a lost answer runs once.
	const own = { jobId: 'aaaabbbbcccc' };
	assert.equal((await s.run('three', own)).json.jobId, own.jobId);
	const again = await s.run('three', own);
	assert.deepEqual([again.status, again.json.seen], [409, true]);
	assert.equal((await s.end(own.jobId)).json.result, 'ok three');
	assert.equal((await s.run('four', { jobId: 'no' })).status, 400);
	assert.match((await s.run('x', { repo: 'other', branch: 'b' })).json.error, /repo must be one of app/);
});

test('the cell sends its records before the answer of a job is stored; a failed send still lets the job end', async t => {
	const order = []; let jobId;
	let s;
	s = await start(t, { sendRecords: async () => { order.push(`send, answer stored: ${(await s.call('/jobs/' + jobId)).status !== 404 && (await s.call('/jobs/' + jobId)).json.state === 'done'}`); } });
	const sent = await s.run('one');
	jobId = sent.json.jobId;
	assert.equal((await s.end(sent.json.jobId)).json.result, 'ok one');
	assert.deepEqual(order, ['send, answer stored: false']);
	const bad = await start(t, { sendRecords: async () => { throw new Error('receiver away'); } });
	const got = await bad.end((await bad.run('two')).json.jobId);
	assert.deepEqual([got.json.exitCode, got.json.result], [0, 'ok two']);
});

test('a job gets only the allowed environment, the checkout additions and every key of the vault, read at each start', async t => {
	const s = await start(t);
	const env = async more => JSON.parse((await s.end((await s.run('env', more)).json.jobId)).json.result);
	const plain = await env();
	// The result is masked: a key value or the GitHub token never comes back.
	assert.equal(plain.GH_TOKEN, '[redacted]');
	assert.equal(plain.BUILD_KEY, '[redacted]');
	assert.equal(plain.APP_KEY, '[redacted]', 'a call gets every key too');
	for (const name of Object.keys(SECRETS)) assert.equal(plain[name], undefined, name);
	const repo = await env({ repo: 'app', branch: 'work' });
	assert.equal(repo.FROM_CHECKOUT, 'acme/app');
	assert.ok(repo.APP_KEY && repo.BUILD_KEY);
	assert.equal(repo.CELL_TOKEN, undefined);
	assert.equal(s.loads(), 2);
	assert.equal(s.finished.at(-1).stopped, false);
});

test('the address of a job is cloned, listed or not; a bad one is a 400; with no list the address is needed', async t => {
	const s = await start(t);
	const from = async more => JSON.parse((await s.end((await s.run('env', { repo: 'app', branch: 'work', ...more })).json.jobId)).json.result).FROM_CHECKOUT;
	assert.equal(await from({ address: 'rival/app' }), 'rival/app');
	assert.equal(await from({ repo: 'new', address: 'acme/.github' }), 'acme/.github');
	for (const address of ['', null, 7, ['acme/app'], 'app', 'acme/', '/app', 'acme/.', 'acme/..', 'acme/app.git', 'acme/.git', '-acme/app', 'ac.me/app', 'acme/a b', 'acme/a;id', 'acme/$(id)', 'acme/app\n', 'acme/app/x', 'https://github.com/acme/app', `${'a'.repeat(40)}/app`, `acme/${'a'.repeat(101)}`]) {
		const no = await s.run('x', { repo: 'app', branch: 'work', address });
		assert.deepEqual([no.status, no.json.code], [400, 'bad-address'], JSON.stringify(address));
	}
	assert.equal(validAddress(`${'a'.repeat(39)}/${'a'.repeat(100)}`), true);
	assert.equal((await s.run('x', { address: 'acme/app' })).status, 400);
	assert.equal((await s.run('x', { address: 'acme/app', repo: 'a b', branch: 'work' })).status, 400);

	const any = await start(t, { repos: {} });
	assert.deepEqual((await any.call('/repos')).json, { repos: [] });
	assert.equal((await any.run('x', { repo: 'app', branch: 'work', address: 'acme/app' })).status, 202);
	const no = await any.run('x', { repo: 'app', branch: 'work' });
	assert.deepEqual([no.status, no.json.code], [400, 'repo-not-listed']);
	assert.match(no.json.error, /repo must be one of \(none\).*must give the address/);
	const wrong = await start(t, { repos: { app: 'app' } });
	assert.match((await wrong.run('x', { repo: 'app', branch: 'work' })).json.error, /does not give app as owner\/name/);
});

test('every job gets the same keys whatever its address; a name that is never a key is left out', async t => {
	assert.deepEqual(jobKeys({ A: '1', CELL_TOKEN: '2', OP_CONNECT_TOKEN: '3', ANTHROPIC_API_KEY: '4', CLAUDE_CODE_OAUTH_TOKEN: '5' }), { A: '1' });
	assert.deepEqual(jobKeys(null), {});
	const s = await start(t);
	const got = async more => { const e = JSON.parse((await s.end((await s.run('env', { branch: 'work', ...more })).json.jobId)).json.result); return ['BUILD_KEY', 'APP_KEY'].filter(k => k in e); };
	for (const more of [{ repo: 'app' }, { repo: 'other-name', address: 'Acme/App' }, { repo: 'app', address: 'rival/app' }]) assert.deepEqual(await got(more), ['BUILD_KEY', 'APP_KEY'], JSON.stringify(more));
});

test('a job keeps the address it began with: sent again, waited on, cancelled and after a restart', async t => {
	const s = await start(t);
	const jobId = 'aaaabbbbcccc', first = { repo: 'app', branch: 'work', address: 'rival/app', jobId };
	assert.equal((await s.run('sleep', first)).status, 202);
	while (JSON.parse(fs.readFileSync(path.join(s.config.stateDir, 'jobs', `${jobId}.json`), 'utf8')).state !== 'running') await new Promise(r => setTimeout(r, 20));
	assert.equal((await s.run('sleep', { ...first, address: 'acme/app' })).json.seen, true);
	assert.equal((await s.call(`/jobs/${jobId}`)).json.address, 'rival/app');
	// A receiver that starts on the same records with another list.
	const stateDir = path.join(s.dir, 'again');
	fs.cpSync(path.join(s.config.stateDir, 'jobs'), path.join(stateDir, 'jobs'), { recursive: true });
	createService({ config: { ...s.config, stateDir, service: { repos: { app: 'acme/new' } } }, token: TOKEN });
	assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', `${jobId}.json`), 'utf8')).body.address, 'rival/app');
	await s.call(`/jobs/${jobId}/cancel`, {});
	const end = await s.end(jobId);
	assert.deepEqual([end.json.state, end.json.address], ['cancelled', 'rival/app']);
});

test('a refused checkout is the answer of the job, with its code', async t => {
	const s = await start(t, { refuse: { code: 'repo-not-readable', error: 'cannot read acme/app' } });
	const { jobId } = (await s.run('x', { repo: 'app', branch: 'work' })).json, got = await s.end(jobId);
	assert.deepEqual([got.status, got.json], [422, { jobId, error: 'cannot read acme/app', code: 'repo-not-readable', address: 'acme/app' }]);
});

test('the list is optional, and a sheet without one names no repositories', async () => {
	for (const CELL_REPOS of [undefined, '', ' ', '{}', 'null']) {
		assert.deepEqual(repoList({ CELL_REPOS }), {});
		assert.equal('repos' in await sheet({ env: { CELL_REPOS } }), false);
	}
	assert.deepEqual((await sheet({ env: { CELL_REPOS: '{"b":"acme/b","a":"acme/a"}' } })).repos, ['a', 'b']);
});

test('steps arrive on a held poll, redacted and short; a message reaches the running agent', async t => {
	const s = await start(t);
	const id = (await s.run('steps', { steps: true })).json.jobId;
	let steps = [];
	while (steps.length < 2) steps = steps.concat((await s.call(`/jobs/${id}?hold=2&steps=${steps.length}`)).json.steps);
	assert.equal(steps[0], 'Looking now');
	assert.match(steps[1], /^Bash: echo \[redacted\] x+$/);
	assert.equal(steps[1].length, 200);
	assert.equal((await s.call(`/jobs/${id}/message`, { text: 'stop early' })).json.state, 'delivered');
	const got = await s.end(id);
	assert.match(got.json.result, /stop early/);
	assert.equal(got.json.messages[0].text, 'stop early');
	assert.equal((await s.call(`/jobs/${id}/message`, { text: 'late' })).status, 409);
});

test('a stop kills a job that ignores SIGTERM, saves its work and says cancelled', async t => {
	const s = await start(t, { finish: () => ({ note: 'saved', pushRefused: 'no', patch: 'P' }) });
	const id = (await s.run('stubborn', { repo: 'app', branch: 'work' })).json.jobId;
	const pidFile = path.join(s.dir, 'pid');
	while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8')) await new Promise(r => setTimeout(r, 20));
	assert.equal((await s.call(`/jobs/${id}/cancel`, {})).json.state, 'cancelled');
	const got = await s.end(id);
	assert.deepEqual([got.json.state, got.json.exitCode, got.json.patch], ['cancelled', 1, 'P']);
	assert.match(got.json.reason, /cancelled by the caller.*saved/);
	assert.equal(s.finished[0].stopped, true);
	assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0));
	assert.equal((await s.call(`/jobs/${id}/cancel`, {})).json.state, 'already-done');
});

const COMMIT = 'c'.repeat(40);
const cancelled = async (s, over = {}) => {
	const id = (await s.run('sleep', { repo: 'app', branch: 'work', ...over })).json.jobId;
	while ((await s.call(`/jobs/${id}`)).json.status !== 'running') await new Promise(r => setTimeout(r, 10));
	return { id, ask: (query = '') => s.call(`/jobs/${id}/cancel${query}`, {}) };
};

test('what a job left in the background ends with the job, and the work of another job goes on', async t => {
	const s = await start(t);
	const pids = n => fs.readFileSync(path.join(s.dir, n), 'utf8').split(' ').map(Number);
	const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
	const send = async prompt => { const r = await s.run(prompt, { repo: 'app', address: 'acme/app', branch: 'work' }); assert.equal(r.status, 202, JSON.stringify(r.json)); return r.json.jobId; };
	const other = await send('leave b');
	while (!fs.existsSync(path.join(s.dir, 'b')) || pids('b').length < 2) await new Promise(r => setTimeout(r, 20));
	const r = await s.end(await send('leave a'));
	assert.deepEqual([r.json.exitCode, r.json.result], [0, 'left']);
	assert.deepEqual(pids('a').map(alive), [false, false], 'its background program and the child of that are gone');
	assert.deepEqual(pids('b').map(alive), [true, true], 'the other job still has its own');
	await s.call(`/jobs/${other}/cancel`, {});
	await s.end(other);
	assert.deepEqual(pids('b').map(alive), [false, false]);
});

test('a cancel waits until the work is saved; two at once, a later one and the status give the same words, also after a restart', async t => {
	let ended = false;
	const s = await start(t, { finish: async () => { await new Promise(r => setTimeout(r, 200)); ended = true; return { saved: COMMIT, note: 'pushed' }; } });
	const { id, ask } = await cancelled(s);
	const both = await Promise.all([ask().then(r => (assert.equal(ended, true), r)), ask()]);
	for (const r of both) assert.deepEqual([r.status, r.json], [200, { jobId: id, state: 'cancelled', saved: COMMIT }]);
	assert.equal(s.finished.length, 1, 'saved once');
	assert.deepEqual((await ask()).json, { jobId: id, state: 'already-done', saved: COMMIT });
	assert.equal((await s.call(`/jobs/${id}`)).json.saved, COMMIT);
	// The same store read by a receiver that starts again.
	const again = createService({ config: s.config, token: TOKEN });
	await new Promise(r => again.server.listen(0, '127.0.0.1', r));
	t.after(() => again.close());
	const r = await fetch(`http://127.0.0.1:${again.server.address().port}/jobs/${id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
	assert.deepEqual(await r.json(), { jobId: id, state: 'already-done', saved: COMMIT });
});

test('a cancel says nothing to save, or why the work was not saved, and never both', async t => {
	const none = await cancelled(await start(t, { finish: () => ({ saved: null, nothing: true }) }));
	assert.deepEqual((await none.ask()).json, { jobId: none.id, state: 'cancelled', saved: null, nothing: true });
	const no = await cancelled(await start(t, { finish: () => ({ saved: null, unsaved: 'the push was refused with gh-value', pushRefused: 'refused' }) }));
	assert.deepEqual((await no.ask()).json, { jobId: no.id, state: 'cancelled', saved: null, unsaved: 'the push was refused with [redacted]' });
	const threw = await cancelled(await start(t, { finish: () => { throw new Error('disk gone'); } }));
	const said = (await threw.ask()).json;
	assert.deepEqual([said.saved, said.nothing], [null, undefined]);
	assert.match(said.unsaved, /could not be saved: disk gone/);
	const bare = await cancelled(await start(t), { repo: undefined, branch: undefined });
	assert.equal((await bare.ask()).json.nothing, true);
});

test('a cancel over its limit answers as before, with no word of a save; the status has it once the job ended', async t => {
	let free;
	const s = await start(t, { holdMs: 100, finish: () => new Promise(r => { free = () => r({ saved: COMMIT }); }) });
	const { id, ask } = await cancelled(s);
	assert.deepEqual((await ask()).json, { jobId: id, state: 'cancelled' });
	assert.deepEqual((await ask('?hold=0')).json, { jobId: id, state: 'cancelled' });
	while (!free) await new Promise(r => setTimeout(r, 10));
	free();
	assert.equal((await s.end(id)).json.saved, COMMIT);
});

test('at capacity a POST is held for a slot, then 429 with no wait; a drain answers 503 with one', async t => {
	const s = await start(t, { slots: 1, holdMs: 150 });
	const id = (await s.run('sleep')).json.jobId;
	const full = await s.run('more');
	assert.deepEqual([full.status, full.headers.get('retry-after')], [429, null]);
	assert.match(full.json.error, /^at capacity: 1 of 1 slots busy \[service \d+s\]$/);
	const drained = s.service.drain();
	const no = await s.run('later');
	assert.deepEqual([no.status, no.json.draining], [503, true]);
	assert.ok(Number(no.headers.get('retry-after')) > 0);
	await s.call(`/jobs/${id}/cancel`, {});
	await drained;
});

test('the refusal at capacity names who holds each slot and for how long, and no word of a brief', async t => {
	const s = await start(t, { slots: 2, holdMs: 100 });
	const a = (await s.run('sleep', { caller: 'of:T-8' })).json.jobId;
	const b = (await s.run('sleep', {})).json.jobId;
	const full = await s.run('the brief of the refused job', { caller: 'of:T-9' });
	assert.equal(full.status, 429);
	assert.match(full.json.error, /^at capacity: 2 of 2 slots busy \[of:T-8 \d+s, service \d+s\]$/);
	assert.doesNotMatch(JSON.stringify(full.json), /sleep|brief|service-token/);
	for (const id of [a, b]) await s.call(`/jobs/${id}/cancel`, {});
});

// Waits until `want` is what /health says of the two limits: [jobs in use, calls in use].
const using = async (s, want) => {
	for (;;) {
		const { slots, callSlots } = (await s.call('/health')).json;
		if (slots.inUse === want[0] && (callSlots?.inUse ?? null) === want[1]) return { slots, callSlots };
		await new Promise(r => setTimeout(r, 10));
	}
};
const REPO = { repo: 'app', branch: 'work' };

test('calls have slots of their own: a full kind never holds the other, and every status shows both', async t => {
	const s = await start(t, { slots: 1, callSlots: 2, holdMs: 100 });
	for (let i = 0; i < 2; i++) assert.equal((await s.run('sleep')).status, 202);
	const full = await s.run('sleep');
	assert.deepEqual([full.status, full.headers.get('retry-after')], [429, null]);
	assert.match(full.json.error, /^at capacity: 2 of 2 slots busy \[service \d+s, service \d+s\]$/);
	const waiting = s.run('sleep');
	assert.equal((await s.run('sleep', REPO)).status, 202, 'a job starts while a call waits');
	assert.equal((await waiting).status, 429);
	assert.deepEqual(await using(s, [1, 2]), { slots: { limit: 1, inUse: 1 }, callSlots: { limit: 2, inUse: 2 } });
	assert.deepEqual((await s.call('/room')).json, { room: false, reason: 'at capacity', slots: { limit: 1, inUse: 1 }, callSlots: { limit: 2, inUse: 2 } });

	const other = await start(t, { slots: 1, callSlots: 1, holdMs: 100 });
	await other.run('sleep', REPO);
	const job = other.run('sleep', REPO);
	assert.equal((await other.run('sleep')).status, 202, 'a call starts while a job waits');
	assert.equal((await job).status, 429);
});

test('waiting calls start in the order they came; one that hung up loses its place', async t => {
	const s = await start(t, { slots: 1, callSlots: 1, holdMs: 10_000 });
	const first = (await s.run('sleep')).json.jobId;
	const order = [], sent = [], gone = new AbortController();
	const arrive = async work => { const before = s.service.waiting().callSlots; sent.push(work()); while (s.service.waiting().callSlots === before) await new Promise(r => setTimeout(r, 5)); };
	const url = `http://127.0.0.1:${s.service.server.address().port}/run`;
	await arrive(() => fetch(url, { method: 'POST', signal: gone.signal, headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ kind: 'judgment', prompt: 'gone', jobId: 'aaaaaaaaaaaa' }) }).catch(() => order.push('gone')));
	for (const n of ['one', 'two', 'three']) await arrive(() => s.run(n).then(r => { assert.equal(r.status, 202); order.push(n); }));
	gone.abort();
	while (s.service.waiting().callSlots !== 3) await new Promise(r => setTimeout(r, 5));
	await s.call(`/jobs/${first}/cancel`, {});
	await Promise.all(sent);
	assert.deepEqual(order, ['gone', 'one', 'two', 'three']);
	assert.equal((await s.call('/jobs/aaaaaaaaaaaa')).status, 404);
	await using(s, [0, 0]);
});

test('without callSlots a call takes a job slot; a limit of 0 is refused at once with its reason', async t => {
	const shared = await start(t, { slots: 1, holdMs: 50 });
	await shared.run('sleep');
	assert.equal((await shared.run('sleep', REPO)).status, 429);
	await using(shared, [1, null]);

	const none = await start(t, { slots: 1, callSlots: 0 });
	const no = await none.run('x');
	assert.deepEqual([no.status, no.json.code, no.headers.get('retry-after')], [503, 'no-calls', null]);
	assert.match(no.json.error, /takes no calls/);
	assert.equal((await none.run('x', REPO)).status, 202);

	const only = await start(t, { slots: 0, callSlots: 1 });
	const job = await only.run('x', REPO);
	assert.deepEqual([job.status, job.json.code], [503, 'calls-only']);
	assert.equal((await only.end((await only.run('x')).json.jobId)).json.result, 'ok x');
	assert.match((await only.call('/room')).json.reason, /takes only calls/);
});

test('a drain sends a waiting call away', async t => {
	const s = await start(t, { slots: 1, callSlots: 1, holdMs: 10_000 });
	const id = (await s.run('sleep')).json.jobId, waits = s.run('sleep');
	while (!s.service.waiting().callSlots) await new Promise(r => setTimeout(r, 5));
	const drained = s.service.drain(), no = await waits;
	assert.deepEqual([no.status, no.json.draining], [503, true]);
	await s.call(`/jobs/${id}/cancel`, {});
	await drained;
});

test('the limits are read from the variables', () => {
	const of = (CELL_SLOTS, CELL_CALL_SLOTS) => slotLimits({ CELL_SLOTS, CELL_CALL_SLOTS });
	assert.deepEqual([of(), of('3'), of('0'), of('3', ''), of('x')], [{ slots: 1 }, { slots: 3 }, { slots: 1 }, { slots: 3 }, { slots: 1 }]);
	assert.deepEqual([of('3', '12'), of('3', '0'), of('0', '12'), of(undefined, '12')], [{ slots: 3, callSlots: 12 }, { slots: 3, callSlots: 0 }, { slots: 0, callSlots: 12 }, { slots: 1, callSlots: 12 }]);
	for (const bad of ['-1', '1.5', 'many']) assert.throws(() => of('1', bad), /CELL_CALL_SLOTS must be a whole number/);
});

test('a call works in an empty folder of its own, gone after it, with every key and no shared build folder', async t => {
	const s = await start(t, { callSlots: 2 });
	const place = async (more = {}) => { const { jobId } = (await s.run('place', more)).json; return { jobId, ...JSON.parse((await s.end(jobId)).json.result) }; };
	const [a, b] = await Promise.all([place(), place()]);
	assert.notEqual(a.cwd, b.cwd);
	for (const got of [a, b]) {
		assert.equal(path.basename(got.cwd), got.jobId);
		assert.deepEqual(got.files, []);
		// Pool Shark is told the folder: without --cwd it uses one shared by every job.
		assert.equal(fs.existsSync(got.args[got.args.indexOf('--cwd') + 1]), false);
		assert.equal(path.basename(got.args[got.args.indexOf('--cwd') + 1]), got.jobId);
		assert.deepEqual([got.env.APP_KEY, got.env.CARGO_TARGET_DIR, got.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS], ['[redacted]', undefined, '1']); // a call gets every key too, masked in the answer
	}
	const { jobId } = (await s.run('sleep')).json;
	const folder = path.join(s.config.scratch, 'jobs', jobId);
	while (!fs.existsSync(folder)) await new Promise(r => setTimeout(r, 10));
	await s.call(`/jobs/${jobId}/cancel`, {});
	assert.deepEqual(fs.readdirSync(path.dirname(folder)), [], 'also after a stop');
	assert.ok((await place(REPO)).env.CARGO_TARGET_DIR);
	// What a restart cut off is removed at the next start.
	fs.mkdirSync(folder, { recursive: true });
	createService({ config: { ...s.config, stateDir: path.join(s.dir, 'again') }, token: TOKEN });
	assert.equal(fs.existsSync(folder), false);
});

// The requests of Pool Shark's client (src/engine/remote.mjs) for a call: POST /run with these fields only, then GET ?steps=1 with no hold.
test("a call in the words of Pool Shark's client: sent, read, refused by its status, stopped by its caller", async t => {
	const s = await start(t, { slots: 1, callSlots: 1, holdMs: 100 });
	const send = (jobId, prompt) => s.call('/run', { protocol: 1, jobId, kind: 'mechanical', prompt, detach: true, model: 'claude-x', timeoutMin: 5 });
	const read = async jobId => { for (;;) { const r = await s.call(`/jobs/${jobId}?steps=1`); if (r.status !== 202) return r; assert.ok(['queued', 'running'].includes(r.json.status)); await new Promise(r => setTimeout(r, 20)); } };
	const sent = await send('aaaaaaaaaaa1', 'hello');
	assert.deepEqual([sent.status, sent.json.jobId], [202, 'aaaaaaaaaaa1']);
	const got = await read('aaaaaaaaaaa1');
	assert.deepEqual([got.status, got.json.jobId, got.json.exitCode, got.json.result, got.json.account], [200, 'aaaaaaaaaaa1', 0, 'ok hello', 1]);
	assert.equal((await send('aaaaaaaaaaa1', 'hello')).json.seen, true);
	// The client stops without a word: the call runs on in its slot until `poolshark cancel <id>`.
	await send('aaaaaaaaaaa2', 'sleep');
	await using(s, [0, 1]);
	assert.equal((await send('aaaaaaaaaaa3', 'hello')).status, 429);
	assert.equal((await s.call('/jobs/aaaaaaaaaaa2/cancel', undefined, {})).status, 404);
	assert.equal((await s.call('/jobs/aaaaaaaaaaa2/cancel', {})).json.state, 'cancelled');
	assert.deepEqual([(await read('aaaaaaaaaaa2')).json.exitCode], [1]);
	await using(s, [0, 0]);
	// A caller that waits on the request itself stops the call by hanging up.
	const ac = new AbortController();
	const held = fetch(`http://127.0.0.1:${s.service.server.address().port}/run`, { method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ kind: 'judgment', prompt: 'sleep' }) }).catch(() => 'stopped');
	await using(s, [0, 1]);
	ac.abort();
	assert.equal(await held, 'stopped');
	await using(s, [0, 0]);
	for (const more of [{ permissionMode: 'plan' }, { address: 'acme/app' }, { repo: 'app' }, { branch: 'work' }, { kind: 'review' }, { timeoutMin: 121 }, { model: '_x' }]) assert.equal((await s.run('x', more)).status, 400, JSON.stringify(more));
});

const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001', NEXT = 'bbbbbbbb-0000-4000-8000-000000000002';

test('a job goes on in the session it names with the short words alone, and the answer names the session', async t => {
	const s = await start(t);
	const { jobId } = (await s.run('whole prompt', { ...REPO, session: { id: SESSION, prompt: 'the faults' } })).json;
	const { json } = await s.end(jobId), got = JSON.parse(json.result);
	assert.equal(got.resume, SESSION);
	assert.match(got.input, /the faults$/);
	assert.doesNotMatch(got.input, /whole prompt/);
	assert.deepEqual(json.session, { id: SESSION, resumed: true });
	// A job that names none says the session it ran in, so the next job can go on in it.
	const first = await s.end((await s.run('whole prompt', REPO)).json.jobId);
	assert.deepEqual(first.json.session, { id: NEXT });
});

test('a session that is gone, or a Pool Shark that cannot go on in one, starts a new session with the whole prompt in the same job', async t => {
	const s = await start(t);
	for (const [words, why] of [['gone faults', /No conversation found/], ['old faults', /cannot go on in a session/]]) {
		const { json } = await s.end((await s.run('whole prompt', { ...REPO, session: { id: SESSION, prompt: words } })).json.jobId), got = JSON.parse(json.result);
		assert.deepEqual([json.exitCode, got.resume], [0, null], words);
		assert.match(got.input, /may have worked in this checkout[^]*whole prompt$/);
		assert.deepEqual([json.session.id, json.session.resumed], [NEXT, false]);
		assert.match(json.session.why, why);
	}
});

test('a fault that is not the session\'s starts no second call, and a malformed session is refused', async t => {
	const s = await start(t);
	const { json } = await s.end((await s.run('whole prompt', { ...REPO, session: { id: SESSION, prompt: 'limit faults' } })).json.jobId);
	assert.notEqual(json.exitCode, 0);
	assert.match(json.reason, /no room/);
	for (const session of [null, 'x', {}, { id: SESSION }, { id: '--model', prompt: 'p' }, { id: SESSION, prompt: ' ' }]) assert.equal((await s.run('x', { ...REPO, session })).status, 400, JSON.stringify(session));
	assert.equal((await s.run('x', { session: { id: SESSION, prompt: 'p' } })).status, 400);
});

test('maxTokens and textOnly of a call reach Pool Shark; a malformed one is refused; a job with a repository is run as before', async t => {
	const s = await start(t);
	const args = async more => { const { jobId } = (await s.run('place', more)).json; return JSON.parse((await s.end(jobId)).json.result).args; };
	const base = ['run', '--kind', 'judgment', '--json', '--caller', 'service', '--timeout', '15'];
	assert.deepEqual((await args()).slice(0, -1), [...base, '--cwd']);
	assert.deepEqual((await args({ maxTokens: 900 })).slice(0, -1), [...base, '--max-tokens', '900', '--cwd']);
	// Pool Shark refuses --text-only with --cwd.
	assert.deepEqual(await args({ textOnly: true, maxTokens: 900 }), [...base, '--max-tokens', '900', '--text-only']);
	assert.deepEqual((await args({ ...REPO, textOnly: true, maxTokens: 900 })).slice(0, -1), [...base, '--cwd']);
	for (const maxTokens of [0, -1, 1.5, '900', null, true, [], 1e300]) assert.match((await s.run('x', { maxTokens })).json.error, /maxTokens must be/, JSON.stringify(maxTokens));
	for (const textOnly of [false, 'true', 1, null, {}]) {
		const no = await s.run('x', { textOnly });
		assert.deepEqual([no.status, no.json.error], [400, 'textOnly must be true when it is given'], JSON.stringify(textOnly));
	}
});

test('the answer of a call holds the model, token counts and cost that were printed, and no others', async t => {
	const s = await start(t);
	const of = async more => { const { jobId, ...got } = (await s.end((await s.run('spent', more)).json.jobId)).json; return got; };
	const plain = { lane: null, account: null, exitCode: 0, result: 'r', model: 'claude-x' };
	assert.deepEqual(await of(), { ...plain, usage: { input_tokens: 12, output_tokens: 0 }, cost: 0.25 });
	assert.deepEqual(await of(REPO), { ...plain, address: 'acme/app' });
});

test('a state read with waitMs ends with the job, not at a step, and answers at the end of its time', async t => {
	const s = await start(t, { slots: 1 });
	const steps = (await s.run('steps', { steps: true })).json.jobId;
	while (!(await s.call(`/jobs/${steps}?steps=0`)).json.steps.length) await new Promise(r => setTimeout(r, 20));
	const over = await s.call(`/jobs/${steps}?steps=0&waitMs=100`);
	assert.deepEqual([over.status, over.json.status, over.json.held], [202, 'running', true]);
	assert.ok(over.json.steps.length, 'the steps so far come with it');
	const from = Date.now(), waits = s.call(`/jobs/${steps}?steps=0&waitMs=20000`);
	while (!s.service.waiting().ends) await new Promise(r => setTimeout(r, 5));
	await s.call(`/jobs/${steps}/message`, { text: 'end now' });
	const got = await waits;
	assert.deepEqual([got.status, got.json.exitCode], [200, 0]);
	assert.match(got.json.result, /end now/);
	assert.ok(Date.now() - from < 15_000, 'answered at the end of the job');
	assert.equal((await s.call(`/jobs/${steps}?waitMs=20000`)).status, 200, 'a job that has ended is answered at once');
	assert.equal((await s.call('/jobs/0123456789ab?waitMs=20000')).status, 404);
});

test('many waiting reads hold no slot, end together at a stop, and one that hung up is let go', async t => {
	const s = await start(t, { slots: 1, callSlots: 2 });
	const id = (await s.run('sleep')).json.jobId;
	await using(s, [0, 1]);
	const ends = async n => { while (s.service.waiting().ends !== n) await new Promise(r => setTimeout(r, 5)); };
	// In groups: a Mac refuses more than 128 connections that arrive in one instant.
	const reads = [];
	while (reads.length < 200) { for (let i = 0; i < 50; i++) reads.push(s.call(`/jobs/${id}?waitMs=20000`)); await ends(reads.length); }
	const url = `http://127.0.0.1:${s.service.server.address().port}/jobs/${id}?waitMs=20000`;
	const gone = new AbortController();
	const left = fetch(url, { signal: gone.signal, headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => 'gone');
	await ends(201);
	gone.abort();
	assert.equal(await left, 'gone');
	await ends(200);
	await using(s, [0, 1]);
	assert.equal((await s.end((await s.run('hello')).json.jobId)).json.result, 'ok hello');
	assert.equal((await s.call(`/jobs/${id}/cancel`, {})).json.state, 'cancelled');
	for (const r of await Promise.all(reads)) assert.deepEqual([r.status, r.json.state], [200, 'cancelled']);
	await using(s, [0, 0]);
});

test('an ended job is forgotten after 14 days', async t => {
	const s = await start(t);
	const stateDir = path.join(s.dir, 'again'), at = days => new Date(Date.now() - days * 86_400_000).toISOString();
	fs.mkdirSync(path.join(stateDir, 'jobs'), { recursive: true });
	for (const [id, days] of [['aaaaaaaaaaaa', 13], ['bbbbbbbbbbbb', 15]]) fs.writeFileSync(path.join(stateDir, 'jobs', `${id}.json`), JSON.stringify({ state: 'done', status: 200, body: {}, endedAt: at(days) }));
	createService({ config: { ...s.config, stateDir }, token: TOKEN });
	assert.deepEqual(fs.readdirSync(path.join(stateDir, 'jobs')), ['aaaaaaaaaaaa.json']);
});

test('the private list is asked for once, then stored', async t => {
	const s = await start(t);
	const text = '# spillproof wordlist v2\nabc\n';
	const sha = createHash('sha256').update(text).digest('hex');
	const job = words => s.run('w', { repo: 'app', branch: 'work', words });
	assert.equal((await job({ sha256: sha })).json.wordsWanted, true);
	assert.equal((await job({ sha256: sha, text })).status, 202);
	assert.equal((await job({ sha256: sha })).status, 202);
	assert.equal(fs.readFileSync(path.join(s.config.stateDir, 'spillproof', 'list'), 'utf8'), text);
});

test('a job a restart cut off is stored as failed and not run again', async t => {
	const s = await start(t);
	const stateDir = path.join(s.dir, 'again');
	fs.mkdirSync(path.join(stateDir, 'jobs'), { recursive: true });
	fs.writeFileSync(path.join(stateDir, 'jobs', 'abcdefabcdef.json'), '{"state":"running"}');
	createService({ config: { ...s.config, stateDir }, token: TOKEN });
	const rec = JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', 'abcdefabcdef.json'), 'utf8'));
	assert.deepEqual([rec.state, rec.body.exitCode], ['done', 1]);
	assert.match(rec.body.reason, /restarted/);
	assert.deepEqual([rec.body.saved, rec.body.nothing], [null, undefined], 'no save is claimed');
});

test('output is capped; key shapes are masked; the pool settings name one login source', async () => {
	const r = await exec(process.execPath, ['-e', 'process.stdout.write("a".repeat(5000))'], { maxOutput: 100 });
	assert.equal(r.stdout.length, 100);
	assert.equal(redact(`a ghp_${'b'.repeat(30)} c`), 'a [redacted] c');
	assert.equal(poolConfig('/bin/cswap').cswapPath, '/bin/cswap');
	assert.equal(poolConfig(null).ownLogin, true);
});

test('a receiver that steps aside frees its port and keeps its job, and the next one answers for that job through it', async t => {
	// A Unix socket path holds at most 104 bytes on macOS, and its temp folder is long: keep this folder short.
	// Use the run's own temp folder when it is short (so the leak check sees any leftover); else /tmp.
	const root = os.tmpdir().length <= 40 || !fs.existsSync('/tmp') ? os.tmpdir() : '/tmp';
	const shared = fs.mkdtempSync(path.join(root, 'ca-'));
	t.after(() => fs.rmSync(shared, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const retiring = path.join(shared, 'retiring');
	const old = await start(t, { stateDir: shared, retiring, slots: 1 });
	const id = 'aaaaaaaaaaaa';
	const first = await old.run('sleep', { repo: 'app', branch: 'of/x', jobId: id });
	assert.equal(first.status, 202, JSON.stringify(first.json));
	const realClose = old.service.server.close.bind(old.service.server);
	old.service.server.close = cb => { setTimeout(() => realClose(cb), 150); return old.service.server; }; // a slow machine frees the port late
	const ending = old.service.retire();
	assert.ok(ending.freed instanceof Promise, 'retire says when the port is free');
	await ending.freed; // no clock: a slow machine frees the port later, and the wait follows it
	// The old port answers nothing new; the new receiver takes jobs at once while the old job runs.
	await assert.rejects(fetch(old.url + '/health'));
	// One more slot than the old job holds: the two together keep to the limit.
	const fresh = await start(t, { stateDir: shared, retiring, slots: 2 });
	assert.equal((await fresh.call('/room')).json.room, true);
	assert.equal((await fresh.run('hello', { repo: 'app', branch: 'of/y' })).status, 202);
	// The job the old one runs is found, and cancelled, through the new one.
	assert.equal((await fresh.call(`/jobs/${id}`)).status, 202);
	assert.equal((await fresh.call(`/jobs/${id}/cancel?hold=3`, {})).json.state, 'cancelled');
	await ending;
	assert.deepEqual(fs.readdirSync(retiring), []);
	assert.equal((await fresh.call(`/jobs/${id}`)).json.jobId, id);
	assert.equal((await fresh.call('/jobs/bbbbbbbbbbbb')).status, 404);
});

test('a job that names the browser reads the apps its Mac holds, before its prompt, and its run line comes back', async t => {
	const asked = [];
	const s = await start(t, { browserJob: async ({ request }) => { asked.push(request.run); return { ok: true, env: {}, note: 'The apps of this ticket and where they are: shop is at http://127.0.0.1:4100/.\n', finish: async () => [{ run: request.run, machine: 'other Mac', keys: true }] }; } });
	const done = await s.end((await s.run('input', { browser: { run: 'T-1#1', ticket: 'T-1', body: 'x', machine: 'other Mac' } })).json.jobId);
	assert.match(done.json.result, /shop is at http:\/\/127\.0\.0\.1:4100\/[\s\S]*input$/);
	assert.deepEqual([asked, done.json.browserLines.map(l => l.run)], [['T-1#1'], ['T-1#1']]);
});

test('a receiver with no CELL_VERSION names its build from its own VERSION file, never dev', async () => {
	const { ownVersion } = await import('../cell/receiver/sheet.mjs');
	const own = fs.readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8').trim();
	assert.equal(ownVersion(), own);
	assert.equal((await sheet({ env: {}, platform: 'linux' })).build, `cell-${own}`);
	assert.equal((await sheet({ env: { CELL_VERSION: '9.9.9' }, platform: 'linux' })).build, 'cell-9.9.9');
	assert.equal((await sheet({ env: { RAILWAY_GIT_COMMIT_SHA: 'abc123' }, platform: 'linux' })).build, 'abc123');
	assert.equal(ownVersion(new URL('file:///no/such/folder/')), 'dev');
});

// Live, 2026-12-28: a job that pushes nothing works in the default branch, and the service refused that name before the checkout that
// makes it read-only was ever asked (27 refusals in 3 days, and every receiver update the engine sent).
test('a job may name main or master: its checkout is read-only; a name git refuses is still refused', () => {
	const body = branch => ({ kind: 'judgment', prompt: 'x', repo: 'app', branch });
	for (const b of ['main', 'master', 'work', 'of/b-1']) { assert.equal(validBranch(b), true, b); assert.equal(bodyError(body(b), { app: 'acme/app' }), null, b); }
	for (const b of ['origin/main..x', 'a//b', 'x.lock', 'x/', '']) assert.equal(validBranch(b), false, b);
	assert.match(bodyError(body('a..b'), { app: 'acme/app' }).body.error, /branch is not a valid branch name/);
});

test('a Mac whose sleep is disabled and that sets no limit sends minutes null; a limit it sets, or sleep it allows, sends a number', async () => {
	const deps = pm => ({ ready: async () => ({ ok: true }), fetchOk: async () => true, readable: () => true, exists: () => true, pmset: async () => pm });
	const env = { CELL_BROWSER: '1', CELL_BROWSER_MODULE: '/x', CELL_ENGINE_ADDRESS: 'https://e.example' };
	const mac = (pm, own) => sheet({ env: { ...env, ...(own ? { CELL_SHEET: JSON.stringify(own) } : {}) }, platform: 'darwin', deps: deps(pm) });
	assert.equal((await mac(' SleepDisabled\t\t1')).minutes, null, 'long run passes, no limit set');
	assert.equal((await mac(' SleepDisabled\t\t1', { minutes: 90 })).minutes, 90, 'long run passes, a limit set');
	assert.equal((await mac(' SleepDisabled\t\t0')).minutes, 120, 'sleep allowed: the 120 cap');
});

test('a job gets the engine link only when the receiver holds both the address and the token', async () => {
	const { engineEnv } = await import('../cell/receiver/index.mjs');
	assert.deepEqual(engineEnv({ CELL_ENGINE_ADDRESS: 'https://engine.example:8443', CELL_ENGINE_TOKEN: 'tok-value' }), { OF_ENGINE_ADDRESS: 'https://engine.example:8443', OF_ENGINE_TOKEN: 'tok-value' });
	assert.deepEqual(engineEnv({ CELL_ENGINE_ADDRESS: 'https://engine.example:8443' }), {});
	assert.deepEqual(engineEnv({}), {});
});

test('a job is told where the board copy of the Mac is only when the file in it can be read', async () => {
	const { boardEnv } = await import('../cell/receiver/index.mjs');
	const file = path.join('/made-up/board', 'state', 'work.db'), seen = [];
	assert.deepEqual(boardEnv({ CELL_BOARD_DIR: '/made-up/board', HOME: '/made-up/home' }, f => { seen.push(f); return true; }), { OF_BOARD_COPY: file });
	assert.deepEqual(seen, [file], 'the set folder wins over the home folder');
	assert.deepEqual(boardEnv({ CELL_BOARD_DIR: '/made-up/board' }, () => false), {});
	assert.deepEqual(boardEnv({ CELL_BOARD_DIR: '/made-up/board' }, () => { throw new Error('no such file'); }), {});
	// With no set folder only a Mac has one, under the home folder.
	const home = path.join('/made-up/home', '.outcome-factory', 'board', 'state', 'work.db');
	assert.deepEqual(boardEnv({ HOME: '/made-up/home' }, () => true), process.platform === 'darwin' ? { OF_BOARD_COPY: home } : {});
});

test('a cancel reaches the job that still waits for its browser, and it ends as cancelled, not as a refusal of the browser', async t => {
	let got;
	const s = await start(t, { browserJob: ({ signal }) => new Promise(ok => {
		got = signal;
		const stopped = () => ok({ ok: false, code: 'browser-down', reason: 'the run was stopped while it waited for a place' });
		if (!signal) setTimeout(stopped, 500); else signal.addEventListener('abort', stopped, { once: true });
	}) });
	const id = (await s.run('one', { browser: { run: 'T-1#1' } })).json.jobId;
	while (got === undefined && !(await s.call(`/jobs/${id}`)).json.reason) await new Promise(r => setTimeout(r, 20));
	await s.call(`/jobs/${id}/cancel?hold=3`, {});
	const done = await s.end(id);
	assert.equal(got?.aborted, true);
	assert.match(done.json.reason, /cancelled/);
	assert.doesNotMatch(done.json.reason, /browser-down/);
});

test('the signal of a job goes into the browser code the Mac names', async () => {
	const { browserJobOf } = await import('../cell/receiver/main.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-browser-'));
	const file = path.join(dir, 'stub.mjs');
	fs.writeFileSync(file, 'export const startBrowserJob = async o => ({ ok: true, got: o.signal });\n');
	const signal = AbortSignal.abort();
	const r = await browserJobOf({ CELL_BROWSER: '{"app":"x"}', CELL_BROWSER_MODULE: file, HOME: dir })({ request: { run: 'r' }, signal });
	assert.equal(r.got, signal);
	fs.rmSync(dir, { recursive: true, force: true });
});

// Live, 2026-12-30: a stop of the job service blocked all new work until its last job ended, and its replacement failed on the port.
const shortFolder = t => {
	const root = os.tmpdir().length <= 40 || !fs.existsSync('/tmp') ? os.tmpdir() : '/tmp';
	const shared = fs.mkdtempSync(path.join(root, 'ca-'));
	t.after(() => fs.rmSync(shared, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return shared;
};
const untilOk = async (go, ms = 8000) => { const end = Date.now() + ms; for (;;) { const r = await go(); if (r || Date.now() > end) return r; await new Promise(x => setTimeout(x, 50)); } };

test('the first stop of a Mac hands over at once, a second stops the jobs, and a Linux cell drains and keeps its port', async () => {
	const fake = machine => {
		const calls = [], proc = new EventEmitter();
		const service = { retire: () => { calls.push('retire'); return Promise.resolve(); }, drain: () => { calls.push('drain'); return Promise.resolve(); }, stopAll: () => calls.push('stopAll') };
		return { calls, proc, done: handleStops({ service, machine, proc, ppid: () => 5, pollMs: 5 }) };
	};
	const mac = fake(true);
	mac.proc.emit('SIGTERM');
	await mac.done;
	mac.proc.emit('SIGTERM');
	assert.deepEqual(mac.calls, ['retire', 'stopAll']);
	const linux = fake(false);
	linux.proc.emit('SIGTERM');
	await linux.done;
	linux.proc.emit('SIGTERM');
	assert.deepEqual(linux.calls, ['drain', 'stopAll']);
	// A change of version after a stop hands over once.
	const both = fake(true);
	both.proc.emit('SIGUSR2');
	both.proc.emit('SIGTERM');
	assert.deepEqual(both.calls, ['retire']);
});

test('a Mac hands over when only its launcher ends and leaves it behind', async () => {
	let parent = 100, gone = 0;
	const timer = watchParent({ ppid: () => parent, onGone: () => gone++, pollMs: 5 });
	await new Promise(r => setTimeout(r, 30));
	assert.equal(gone, 0);
	parent = 1;
	assert.equal(await untilOk(() => gone), 1);
	clearInterval(timer);
	const proc = new EventEmitter();
	let handed = 0, now = 7;
	const done = handleStops({ service: { retire: () => { handed++; return Promise.resolve(); }, drain: () => Promise.resolve(), stopAll() {} }, machine: true, proc, ppid: () => now, pollMs: 5 });
	now = 1;
	await done;
	assert.equal(handed, 1);
});

test('after an ordinary stop with a job running, a new service on the same port takes a new job while the old job keeps its folder', async t => {
	const shared = shortFolder(t), retiring = path.join(shared, 'retiring');
	const old = await start(t, { stateDir: shared, retiring, slots: 2 });
	const id = 'cccccccccccc';
	assert.equal((await old.run('sleep', { jobId: id })).status, 202);
	const folder = path.join(old.config.scratch, 'jobs', id);
	await untilOk(() => fs.existsSync(folder));
	fs.writeFileSync(path.join(folder, 'work'), 'x');
	const ending = old.service.retire();
	assert.equal(old.service.retire(), ending, 'a second call is the same handover');
	await ending.freed;
	const fresh = await start(t, { stateDir: shared, retiring, slots: 2 });
	assert.equal((await fresh.run('hello')).status, 202);
	assert.equal(fs.readFileSync(path.join(folder, 'work'), 'utf8'), 'x', 'the running job keeps its work folder');
	assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'jobs', `${id}.json`), 'utf8')).state, 'running', 'it is not marked as cut off');
	assert.equal((await fresh.call(`/jobs/${id}`)).status, 202);
	await fresh.call(`/jobs/${id}/cancel?hold=3`, {});
	await ending;
});

test('a service holds every job it runs under its own process, and a new start leaves the job of a live other process alone', async t => {
	const s = await start(t);
	const id = (await s.run('sleep')).json.jobId;
	assert.equal(JSON.parse(fs.readFileSync(path.join(s.config.stateDir, 'jobs', `${id}.json`), 'utf8')).pid, process.pid);
	await s.call(`/jobs/${id}/cancel?hold=3`, {});
	// No socket: the old service left none (it was killed, or an older version that holds the port).
	const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	t.after(() => other.kill());
	const stateDir = path.join(s.dir, 'state-2'), scratch = path.join(s.dir, 'scratch-2');
	const live = 'abcdefabcdef', dead = 'fedcbafedcba';
	fs.mkdirSync(path.join(stateDir, 'jobs'), { recursive: true });
	fs.mkdirSync(path.join(stateDir, 'run', live), { recursive: true });
	fs.mkdirSync(path.join(scratch, 'jobs', live), { recursive: true });
	fs.writeFileSync(path.join(scratch, 'jobs', live, 'work'), 'x');
	fs.writeFileSync(path.join(stateDir, 'jobs', `${live}.json`), JSON.stringify({ state: 'running', pid: other.pid }));
	fs.writeFileSync(path.join(stateDir, 'jobs', `${dead}.json`), JSON.stringify({ state: 'running', pid: 2 ** 22 + 7 }));
	const next = createService({ config: { ...s.config, stateDir, scratch }, token: TOKEN });
	t.after(() => next.close());
	assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', `${live}.json`), 'utf8')).state, 'running');
	assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', `${dead}.json`), 'utf8')).state, 'done', 'a job whose process is gone is still cut off');
	assert.equal(fs.readFileSync(path.join(scratch, 'jobs', live, 'work'), 'utf8'), 'x');
	assert.ok(fs.existsSync(path.join(stateDir, 'run', live)));
});

test('the old and the new service never run more than one limit together, for jobs and for calls', async t => {
	const shared = shortFolder(t), retiring = path.join(shared, 'retiring');
	const old = await start(t, { stateDir: shared, retiring, slots: 3, callSlots: 2 });
	const jobs = [];
	for (let n = 0; n < 2; n++) jobs.push((await old.run('sleep', { repo: 'app', branch: `of/o${n}` })).json.jobId);
	const call = (await old.run('sleep')).json.jobId;
	const ending = old.service.retire();
	await ending.freed;
	const fresh = await start(t, { stateDir: shared, retiring, slots: 3, callSlots: 2, holdMs: 100 });
	// Of 3 job slots the old one runs 2: the new one takes 1.
	assert.equal((await fresh.run('sleep', { repo: 'app', branch: 'of/n1' })).status, 202);
	const over = await fresh.run('sleep', { repo: 'app', branch: 'of/n2' });
	assert.equal(over.status, 429);
	assert.match(over.json.error, /3 of 3 slots busy/);
	// Of 2 call slots the old one runs 1.
	const sleeper = await fresh.run('sleep');
	assert.equal(sleeper.status, 202);
	assert.equal((await fresh.run('more')).status, 429);
	// One more each time an old job ends.
	await fresh.call(`/jobs/${jobs[0]}/cancel?hold=3`, {});
	assert.equal(await untilOk(async () => (await fresh.run('sleep', { repo: 'app', branch: 'of/n2' })).status === 202), true);
	const three = await fresh.run('three', { repo: 'app', branch: 'of/n3' });
	assert.equal(three.status, 429);
	await fresh.call(`/jobs/${call}/cancel?hold=3`, {});
	assert.equal(await untilOk(async () => (await fresh.run('more')).status === 202), true);
	await fresh.call(`/jobs/${jobs[1]}/cancel?hold=3`, {});
	await ending;
});

test('a job held for a slot that an older service frees is given it without a new request', async t => {
	const shared = shortFolder(t), retiring = path.join(shared, 'retiring');
	const old = await start(t, { stateDir: shared, retiring, slots: 1 });
	const id = (await old.run('sleep', { repo: 'app', branch: 'of/o' })).json.jobId;
	const ending = old.service.retire();
	await ending.freed;
	const fresh = await start(t, { stateDir: shared, retiring, slots: 1, holdMs: 6000 });
	const held = fresh.call('/run', { protocol: 1, kind: 'judgment', prompt: 'waits', repo: 'app', branch: 'of/n', detach: true });
	await new Promise(r => setTimeout(r, 300));
	await fresh.call(`/jobs/${id}/cancel?hold=3`, {});
	assert.equal((await held).status, 202);
	await ending;
});

test('a service that is stopping asks a caller back within 30 seconds, never after the longest time limit of its jobs', async t => {
	const s = await start(t, { slots: 1 });
	const id = (await s.run('sleep', { timeoutMin: 120 })).json.jobId;
	const drained = s.service.drain();
	const no = await s.run('later');
	assert.deepEqual([no.status, no.json.draining, no.headers.get('retry-after')], [503, true, '30']);
	await s.call(`/jobs/${id}/cancel`, {});
	await drained;
});

test('a Mac receiver takes a job over 120 minutes, any other receiver refuses it', async t => {
	for (const [platform, status] of [['darwin', 202], ['linux', 400]]) {
		const s = await start(t, { platform });
		assert.equal((await s.run('x', { timeoutMin: 180 })).status, status, platform);
	}
	const job = { kind: 'judgment', prompt: 'x', timeoutMin: 180 };
	assert.match(bodyError(job, {}).body.error, /from 1 to 120/);
	assert.equal(bodyError(job, {}, 24 * 60), null);
});

const CREDIT = { adapter: '1password', onePassword: { connectUrl: 'http://keys.example.invalid:8080', refs: { ANTHROPIC_API_KEY_MAIN: { vault: 'Keys', item: 'Credit', field: 'credential' }, OTHER_KEY: { vault: 'Keys', item: 'Other', field: 'credential' } } } };

test('the credit key source of the settings reaches the Pool Shark file, and with none set the file is as before', () => {
	const before = poolConfig('/bin/cswap');
	assert.deepEqual(poolConfig('/bin/cswap', creditSettings(undefined)), before);
	assert.deepEqual(before.secrets, { adapter: 'env' });
	const file = JSON.parse(JSON.stringify(poolConfig('/bin/cswap', creditSettings(CREDIT))));
	assert.equal(file.secrets.adapter, '1password');
	assert.equal(file.secrets.onePassword.mode, 'connect');
	assert.equal(file.secrets.onePassword.connectUrl, 'http://keys.example.invalid:8080');
	assert.deepEqual(Object.keys(file.secrets.onePassword.refs), ['ANTHROPIC_API_KEY_MAIN'], 'the key name pattern drops the other name');
	assert.equal(file.cswapPath, '/bin/cswap');
	assert.equal(file.settingsChannelEnv, 'CELL_JOB_SETTINGS');
	assert.equal(JSON.stringify(file).includes('op-connect-value'), false, 'no token in the file');
	assert.equal(creditSettings(JSON.stringify({ ...CREDIT, onePassword: { ...CREDIT.onePassword, connectUrl: undefined } }), { OP_CONNECT_HOST: 'http://host.example.invalid' }).secrets.onePassword.connectUrl, 'http://host.example.invalid');
	for (const bad of [{ ...CREDIT, adapter: 'env' }, { ...CREDIT, adapter: 'keychain' }, { ...CREDIT, keyPattern: '^NOPE' }, { ...CREDIT, keyPattern: '(' }, { adapter: '1password' }, 'x']) assert.throws(() => creditSettings(bad), undefined, JSON.stringify(bad));
});

test('the Connect token reaches only the Pool Shark process, and only when credit keys are set; a job gets none', async t => {
	assert.deepEqual(poolTokenEnv({ OP_CONNECT_TOKEN: 'x' }), {});
	assert.deepEqual(poolTokenEnv({ CELL_POOL_CREDIT: '{}' }), {});
	const s = await start(t, { env: { CELL_POOL_CREDIT: JSON.stringify(CREDIT) } });
	const seen = JSON.parse((await s.end((await s.run('env')).json.jobId)).json.result);
	assert.equal(seen.OP_CONNECT_TOKEN, undefined);
	assert.equal(seen.CELL_POOL_CREDIT, undefined);
	assert.equal(seen.POOLSHARK_CONNECT_TOKEN, 'op-connect-value', 'the Pool Shark process holds it under its own name, which it takes out for the agent');
	const plain = await start(t);
	assert.equal(JSON.parse((await plain.end((await plain.run('env')).json.jobId)).json.result).POOLSHARK_CONNECT_TOKEN, undefined);
});
