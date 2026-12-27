// GitHub reads with a lent token on a cell, with a fake gh, a fake Pool Shark and a fake GitHub.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLender } from '../cell/receiver/gh-lend.mjs';
import { isRead } from '../cell/receiver/gh-read.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { exec } from '../cell/receiver/lib.mjs';

// Not a shape the receiver masks by itself, so only the list of secrets hides it.
const FIRST = 'lent-token-number-one', SECOND = 'lent-token-number-two';

function machine(t, more = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-lend-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const bin = path.join(dir, 'real');
	fs.mkdirSync(bin);
	// The fake gh says which token it got; a route with "refused" is refused to a lent token.
	fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\ncase "$*" in *refused*) case "$GH_TOKEN" in lent-*) echo "HTTP 403" >&2; exit 1;; esac;; *no-branch*) echo "could not determine current branch: HEAD" >&2; echo "$GH_TOKEN" >> "$HOME/asked"; exit 1;; *no-repo*) echo "fatal: not a git repository (or any of the parent directories): .git" >&2; echo "$GH_TOKEN" >> "$HOME/asked"; exit 1;; *no-pull-request*) echo "no pull requests found for branch b" >&2; echo "$GH_TOKEN" >> "$HOME/asked"; exit 1;; esac\necho "$GH_TOKEN"\n', { mode: 0o755 });
	const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, GH_TOKEN: 'gh-own-value', OP_CONNECT_HOST: 'http://127.0.0.1:1', OP_CONNECT_TOKEN: 'connect-value', OP_VAULT: 'Cells', CELL_GH_READ_APPS: '{"reader":"Reader App"}', ...more };
	const pool = { token: FIRST, fail: null, calls: [] };
	const fake = async (cmd, args, options) => {
		if (cmd !== 'poolshark') return exec(cmd, args, options);
		pool.calls.push({ args, env: options.env });
		if (args[0] === 'report') return { code: 0, stdout: '', stderr: '' };
		if (pool.fail) return { code: 3, stdout: '', stderr: pool.fail };
		return { code: 0, stdout: JSON.stringify({ app: 'reader', secret: pool.token, lease: 'l1', lease_ends_at: new Date(Date.now() + 30_000).toISOString() }), stderr: '' };
	};
	const fetchImpl = async () => ({ ok: true, json: async () => ({ resources: { core: { remaining: 4000, reset: 10 }, graphql: { remaining: 3000, reset: 20 } } }) });
	const lender = createLender({ env, stateDir: path.join(dir, 'state'), exec: fake, fetchImpl });
	return { dir, env, pool, lender };
}

test('lending is off unless it is set up', t => {
	assert.equal(machine(t, { CELL_GH_READ_APPS: '' }).lender, null);
});

test('only what is surely a read goes with the lent token', () => {
	for (const call of ['api repos/a/b/pulls', 'api /repos/a/b --jq .name --paginate', 'api -X GET repos/a/b/issues -f state=open', 'api graphql -f query={repository{id}}', 'pr view 1 -R a/b', 'pr checks 1', 'run list']) assert.equal(isRead(call.split(' ')), true, call);
	for (const call of ['api repos/a/b/issues -f title=x', 'api -X POST repos/a/b/issues', 'api --method=DELETE repos/a/b', 'api -XPATCH repos/a/b', 'api repos/a/b --input body.json', 'api user', 'api graphql -f query=mutation{x}', 'api graphql -f query=query{viewer{login}}', 'api graphql -F query=@q.graphql', 'pr merge 1', 'pr create', 'pr list --author @me', 'run rerun 1', 'auth git-credential get', 'repo view']) assert.equal(isRead(call.split(' ')), false, call);
});

test('Pool Shark gets the App keys from this place\'s key store, and the sign-in in its environment only', async t => {
	const m = machine(t);
	const got = await m.lender.lend();
	assert.equal(fs.readFileSync(got.file, 'utf8'), FIRST);
	assert.equal(fs.statSync(got.file).mode & 0o777, 0o600);
	const [lend, report] = m.pool.calls;
	assert.deepEqual(lend.args, ['lend', 'github-reads', '--keep', 'cell']);
	assert.deepEqual(report.args, ['report', 'l1', '--remaining', '3000', '--reset-at', '20']);
	assert.ok(!m.pool.calls.some(c => c.args.join(' ').includes('connect-value') || c.args.join(' ').includes(FIRST)));
	assert.equal(lend.env.OP_CONNECT_TOKEN, 'connect-value');
	assert.equal(lend.env.GH_TOKEN, undefined);
	const config = JSON.parse(fs.readFileSync(lend.env.POOLSHARK_CONFIG, 'utf8'));
	assert.deepEqual(config.secrets.onePassword.refs.GITHUB_APP_READER_PRIVATE_KEY, { vault: 'Cells', item: 'Reader App', field: 'private key' });
	assert.ok(!JSON.stringify(config).includes('connect-value'));
});

async function job(t, m, commands, { during = () => {}, renewMs } = {}) {
	// Plays `poolshark run`: runs each gh call with the job's PATH, and says which token answered it.
	const fake = path.join(m.dir, 'run.cjs');
	fs.writeFileSync(fake, `const fs = require('fs'), { spawnSync } = require('child_process');
const calls = JSON.parse(fs.readFileSync(0, 'utf8').split('\\n').pop());
const gh = c => spawnSync('gh', c.split(' '), { encoding: 'utf8' }).stdout.trim();
const wait = async () => { const out = []; for (const c of calls) { if (c === 'wait') await new Promise(r => setTimeout(r, 400)); else out.push(gh(c)); } process.stdout.write(JSON.stringify({ result: out.join(' ') })); };
wait();
`);
	const env = { ...m.env, PATH: m.lender.bin ? `${m.lender.bin}:${m.env.PATH}` : m.env.PATH };
	const config = { stateDir: path.join(m.dir, 'svc'), scratch: path.join(m.dir, 'scratch'), slots: 1, keys: [], repoKeys: {}, service: { repos: {} } };
	const service = createService({ config, token: 'svc-token-value', checkouts: {}, keys: { load: async () => ({}) }, env, command: [process.execPath, fake], lender: m.lender, renewMs });
	await new Promise(r => service.server.listen(0, '127.0.0.1', r));
	t.after(async () => { service.stopAll(); await service.drain(); await service.close(); });
	const sent = fetch(`http://127.0.0.1:${service.server.address().port}/run`, { method: 'POST', headers: { authorization: 'Bearer svc-token-value' }, body: JSON.stringify({ kind: 'mechanical', prompt: JSON.stringify(commands), steps: true }) });
	during();
	return (await sent).text();
}

test('a job reads with the lent token, writes with GH_TOKEN, and its output shows neither', async t => {
	const m = machine(t);
	const calls = ['api repos/a/b', 'api -X POST repos/a/b/issues', 'api repos/a/refused'];
	// What each call printed, before masking: the fake writes it to files too.
	const text = await job(t, m, calls);
	const answer = JSON.parse(text);
	assert.equal(answer.githubRead, 'lent token');
	assert.equal(answer.result, '[redacted] [redacted] [redacted]');
	assert.deepEqual(answer.steps, ['github read: lent token', 'github read: 1 of 2 reads were not answered for the lent token and used GH_TOKEN; the last: api repos/a/refused: HTTP 403']);
	assert.ok(!text.includes(FIRST) && !text.includes('gh-own-value'));
});

test('the gh of a job sends the lent token for a read only, and the own one when the read is refused', async t => {
	const m = machine(t);
	const { file } = await m.lender.lend();
	const gh = async route => (await exec(path.join(m.lender.bin, 'gh'), route.split(' '), { env: { ...m.env, CELL_GH_TOKEN_FILE: file } })).stdout.trim();
	assert.equal(await gh('api repos/a/b'), FIRST);
	assert.equal(await gh('api -X POST repos/a/b/issues'), 'gh-own-value');
	assert.equal(await gh('pr merge 1'), 'gh-own-value');
	assert.equal(await gh('api repos/a/refused'), 'gh-own-value');
	fs.writeFileSync(file, SECOND);
	assert.equal(await gh('api repos/a/b'), SECOND);
});

test('a branch with no pull request is an answer: the own token is not asked again', async t => {
	const m = machine(t);
	const { file } = await m.lender.lend();
	const reads = path.join(m.dir, 'reads');
	const r = await exec(path.join(m.lender.bin, 'gh'), ['pr', 'view', 'no-pull-request'], { env: { ...m.env, CELL_GH_TOKEN_FILE: file, CELL_GH_READS: reads } });
	assert.equal(r.code, 1);
	assert.match(r.stderr, /no pull requests found/);
	assert.equal(fs.readFileSync(path.join(m.dir, 'asked'), 'utf8'), `${FIRST}\n`);
	assert.equal(fs.readFileSync(reads, 'utf8'), 'lent\n');
});

test('a gh read that fails on the machine before any request is no fallback and is not sent again', async t => {
	const m = machine(t);
	const { file } = await m.lender.lend();
	for (const [word, said] of [['no-branch', /could not determine current branch/], ['no-repo', /not a git repository/]]) {
		const reads = path.join(m.dir, `reads-${word}`);
		fs.rmSync(path.join(m.dir, 'asked'), { force: true });
		const r = await exec(path.join(m.lender.bin, 'gh'), ['pr', 'view', word], { env: { ...m.env, CELL_GH_TOKEN_FILE: file, CELL_GH_READS: reads } });
		assert.equal(r.code, 1);
		assert.match(r.stderr, said);
		assert.equal(fs.readFileSync(path.join(m.dir, 'asked'), 'utf8'), `${FIRST}\n`);
		assert.equal(fs.existsSync(reads), false);
	}
});

test('a token that ends while a job runs is replaced, and the new one is hidden too', async t => {
	const m = machine(t);
	const text = await job(t, m, ['api repos/a/b', 'wait', 'api repos/a/b'], { renewMs: 50, during: () => setTimeout(() => { m.pool.token = SECOND; }, 150) });
	assert.equal(m.lender.values.length, 2);
	assert.ok(!text.includes(FIRST) && !text.includes(SECOND), text);
});

test('when nothing can be lent the job reads with GH_TOKEN and says so', async t => {
	const m = machine(t);
	m.pool.fail = 'no app can lend in github-reads: no app id and private key for reader';
	const answer = JSON.parse(await job(t, m, ['api repos/a/b']));
	assert.deepEqual([answer.githubRead, answer.exitCode], ['GH_TOKEN', 0]);
	assert.deepEqual(answer.steps, [`github read: GH_TOKEN (nothing could be lent: ${m.pool.fail})`]);
});
