// The cell's job service with fakes: a fake account picker (a small node program), fake checkouts and fake keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createService, keyNames, redact } from '../cell/receiver/index.mjs';
import { poolConfig } from '../cell/receiver/main.mjs';
import { exec, repoList, validAddress } from '../cell/receiver/lib.mjs';
import { sheet } from '../cell/receiver/sheet.mjs';

const TOKEN = 'service-token-for-tests';
const SECRETS = { CELL_TOKEN: TOKEN, OP_CONNECT_TOKEN: 'op-connect-value', CELL_CLAUDE_TOKENS: 'login-value', CELL_SPILLPROOF_HASHES: 'hash-list-value', CELL_KEYS: 'x' };
// Plays `poolshark run`: what the prompt says it does; the hook runs as Claude Code would run it.
const FAKE = `
const fs = require('fs'), { spawnSync, spawn } = require('child_process');
const prompt = fs.readFileSync(0, 'utf8').split('\\n').pop();
const hook = event => { const s = JSON.parse(fs.readFileSync(process.env.CELL_JOB_SETTINGS)); return spawnSync('sh', ['-c', s.hooks[event.hook_event_name][0].hooks[0].command], { input: JSON.stringify(event), encoding: 'utf8' }).stdout; };
const done = result => process.stdout.write(JSON.stringify({ result, lane: 'pool', account: 1, model_run: { main: 'm' } }));
if (prompt === 'env') done(JSON.stringify(process.env));
else if (prompt === 'sleep') setInterval(() => {}, 1000);
else if (prompt === 'stubborn') { process.on('SIGTERM', () => {}); fs.writeFileSync(process.env.TMPDIR + '/pid', String(process.pid)); setInterval(() => {}, 1000); }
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
	const keys = { load: async names => { loads++; return Object.fromEntries(names.map(n => [n, `value-of-${n}`])); } };
	const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GH_TOKEN: 'gh-value', ...SECRETS };
	const config = { stateDir: path.join(dir, 'state'), scratch: path.join(dir, 'scratch'), slots: over.slots ?? 2, keys: ['BUILD_KEY', 'CELL_TOKEN'], repoKeys: over.repoKeys ?? { app: ['APP_KEY'] }, service: { repos: over.repos ?? { app: 'acme/app' } } };
	const service = createService({ config, token: TOKEN, checkouts, keys, env, command: [process.execPath, fake], cellVersion: 7, poolshark: '0.10.6', spillproof: '0.3.0', holdMs: over.holdMs ?? 3000, killGraceMs: 200 });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${service.server.address().port}`;
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const call = async (route, body, headers = {}) => {
		const r = await fetch(url + route, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'x-protocol-version': '1', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: r.status, headers: r.headers, json: await r.json() };
	};
	const run = (prompt, more = {}) => call('/run', { protocol: 1, kind: 'judgment', prompt, detach: true, ...more });
	const end = async id => { for (;;) { const r = await call(`/jobs/${id}?hold=2`); if (r.status !== 202) return r; } };
	return { dir, config, service, call, run, end, finished, loads: () => loads };
}

test('health and version need no token; every other route does', async t => {
	const s = await start(t);
	assert.deepEqual((await s.call('/version', undefined, { authorization: '' })).json, { cell: 7, protocol: 1 });
	const health = await s.call('/health', undefined, { authorization: '' });
	assert.deepEqual([health.status, health.json], [200, { ok: true, draining: false, cell: 7, poolshark: '0.10.6', spillproof: '0.3.0' }]);
	const no = await s.call('/repos', undefined, { authorization: 'Bearer wrong' });
	assert.deepEqual([no.status, no.json.ok], [401, false]);
	assert.deepEqual((await s.call('/repos')).json, { repos: ['app'] });
	assert.deepEqual((await s.call('/room')).json, { room: true });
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

test('a job gets only the allowed environment, the checkout additions and its keys, read at each start', async t => {
	const s = await start(t);
	const env = async more => JSON.parse((await s.end((await s.run('env', more)).json.jobId)).json.result);
	const plain = await env();
	// The result is masked: a key value or the GitHub token never comes back.
	assert.equal(plain.GH_TOKEN, '[redacted]');
	assert.equal(plain.BUILD_KEY, '[redacted]');
	assert.equal(plain.APP_KEY, undefined);
	for (const name of Object.keys(SECRETS)) assert.equal(plain[name], undefined, name);
	const repo = await env({ repo: 'app', branch: 'work' });
	assert.equal(repo.FROM_CHECKOUT, 'acme/app');
	assert.ok(repo.APP_KEY);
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

test("one repository's keys go by the address that is cloned, never by the short name a job sends", async t => {
	const repos = { app: 'acme/app', tool: 'acme/tool' };
	const names = (repoKeys, address, list = repos) => keyNames({ keys: ['ALL'], repoKeys, service: { repos: list } }, address).slice(1);
	const both = { app: ['SHORT'], 'Acme/App': ['FULL'] };
	assert.deepEqual(names(both, 'acme/app'), ['SHORT', 'FULL']);
	assert.deepEqual(names(both, 'ACME/aPP'), ['SHORT', 'FULL']);
	for (const address of ['rival/app', 'acme/tool', 'acme/app2', 'acme/ap', 'app', 'app/app', 'acme/app/', undefined, null, '', '__proto__', 'constructor']) assert.deepEqual(names(both, address), [], String(address));
	// A short name the list does not map, maps elsewhere or maps to no address gives nothing.
	for (const list of [{}, null, { app: 'rival/app' }, { app: 'app' }, { app: undefined }]) assert.deepEqual(names({ app: ['SHORT'] }, 'acme/app', list), []);
	assert.deepEqual(names({ constructor: ['A'], toString: ['B'] }, 'acme/app'), []);
	// An entry with a slash is an address, also when the list has the same text as a short name.
	assert.deepEqual(names({ 'rival/app': ['R'] }, 'acme/app', { 'rival/app': 'acme/app' }), []);
	assert.deepEqual(names({ 'acme/app': ['CELL_TOKEN', 'OP_CONNECT_TOKEN'] }, 'acme/app'), []);

	const s = await start(t, { repoKeys: { app: ['SHORT_KEY'], 'acme/app': ['FULL_KEY'] } });
	const got = async more => { const e = JSON.parse((await s.end((await s.run('env', { branch: 'work', ...more })).json.jobId)).json.result); return ['SHORT_KEY', 'FULL_KEY'].filter(k => k in e); };
	assert.deepEqual(await got({ repo: 'app' }), ['SHORT_KEY', 'FULL_KEY']);
	assert.deepEqual(await got({ repo: 'other-name', address: 'Acme/App' }), ['SHORT_KEY', 'FULL_KEY']);
	assert.deepEqual(await got({ repo: 'app', address: 'rival/app' }), []);
	assert.deepEqual(await got({ repo: 'acme/app', address: 'rival/app' }), []);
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

test('the list is optional, and a sheet without one names no repositories', () => {
	for (const CELL_REPOS of [undefined, '', ' ', '{}', 'null']) {
		assert.deepEqual(repoList({ CELL_REPOS }), {});
		assert.equal('repos' in sheet({ env: { CELL_REPOS } }), false);
	}
	assert.deepEqual(sheet({ env: { CELL_REPOS: '{"b":"acme/b","a":"acme/a"}' } }).repos, ['a', 'b']);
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
	assert.deepEqual([full.status, full.headers.get('retry-after'), full.json.error], [429, null, 'at capacity']);
	const drained = s.service.drain();
	const no = await s.run('later');
	assert.deepEqual([no.status, no.json.draining], [503, true]);
	assert.ok(Number(no.headers.get('retry-after')) > 0);
	await s.call(`/jobs/${id}/cancel`, {});
	await drained;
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
