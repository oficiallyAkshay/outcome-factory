import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckouts, WIP_SUBJECT } from '../cell/receiver/checkout.mjs';
import { exec } from '../cell/receiver/lib.mjs';
import { startLimiter } from './fixtures/limiter-stub.mjs';

// The engine's limiter: a job's push takes its turn there (cell/receiver/limit.mjs).
const limiter = await startLimiter();
test.after(() => limiter.stop());

const base = mkdtempSync(join(tmpdir(), 'cell checkout-'));
test.after(() => rmSync(base, { recursive: true, force: true }));
const env = { ...limiter.env, PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid', CARGO_TARGET_DIR: join(base, 'target') };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const origin = join(base, 'origin.git');
const seed = join(base, 'seed');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
execFileSync('git', ['clone', '-q', origin, seed], { env, stdio: 'ignore' });
writeFileSync(join(seed, 'a.txt'), 'a\n');
git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'first'); git(seed, 'push', '-q', 'origin', 'HEAD:main', 'HEAD:work', 'HEAD:other');
const screen = join(base, 'screen.mjs');
writeFileSync(screen, "export const screen = async ({ env }) => env.SPILLPROOF_LIST === 'blocked' ? { code: 1, why: 'screened out' } : { code: 0 };\n");

const calls = [];
let failCommit = false;
const spy = (cmd, args, o) => (calls.push(args), failCommit && args.includes('commit') ? Promise.resolve({ code: 1, stdout: '', stderr: 'no room' }) : exec(cmd, args, o));
const checkouts = createCheckouts({ root: join(base, 'root'), env, exec: spy, stateDir: join(base, 'state'), screen, urlFor: () => origin });
let n = 0;
const prepare = async (o = {}) => checkouts.prepare({ jobId: (++n).toString(16).padStart(12, '0'), address: 'acme/app', branch: 'work', ...o });
const push = (job, ...args) => spawnSync('git', ['-C', job.dir, 'push', ...args], { env: { ...env, ...job.env }, encoding: 'utf8' });
const commit = (dir, file) => { writeFileSync(join(dir, file), `${file}\n`); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', file); };
const tip = branch => git(origin, 'rev-parse', branch);

test('anything but owner/name is refused before git runs', async () => {
	for (const address of [undefined, 'app', '../app', 'acme/..', 'acme/app.git', 'acme/app/x', '-c/app', "acme/a'b", 'acme/a\n', 'https://github.com/acme/app']) assert.match((await prepare({ address })).error, /owner\/name/, String(address));
	assert.equal(calls.length, 0);
	assert.equal(existsSync(join(base, 'root')), false);
});

test('two addresses with one short name share no clone, build folder or saved work; two cases of one address share all', async () => {
	const other = join(base, 'other.git'), asked = [];
	execFileSync('git', ['clone', '-q', '--bare', origin, other], { env });
	const root = join(base, 'two');
	const two = createCheckouts({ root, env, stateDir: join(base, 'two-state'), screen, urlFor: a => (asked.push(a), a.toLowerCase() === 'acme/app' ? origin : other) });
	const [a, b, c] = await Promise.all(['acme/app', 'rival/app', 'ACME/App'].map((address, i) => two.prepare({ jobId: `a0000000000${i}`, address, branch: 'other' })));
	assert.deepEqual([a, b, c].map(j => git(j.dir, 'remote', 'get-url', 'origin')), [origin, other, origin]);
	assert.deepEqual(readdirSync(join(root, 'clones-by-address')).sort(), ['acme%2Fapp.git', 'rival%2Fapp.git']);
	assert.deepEqual(asked, ['acme/app', 'rival/app']);
	assert.equal(new Set([a.dir, b.dir, c.dir]).size, 3);
	assert.notEqual(a.env.CARGO_TARGET_DIR, b.env.CARGO_TARGET_DIR);
	assert.equal(a.env.CARGO_TARGET_DIR, c.env.CARGO_TARGET_DIR);
	const before = tip('other');
	writeFileSync(join(b.dir, 'rival.txt'), 'x\n');
	const saved = await b.finish({ stopped: true });
	assert.equal(saved.pushRefused, undefined, saved.note);
	assert.equal(tip('other'), before);
	assert.notEqual(git(other, 'rev-parse', 'other'), before);
	await a.finish({}); await c.finish({});
});

test('a clone an older cell kept by short name is never used', async () => {
	const root = join(base, 'old'), old = join(root, 'clones', 'acme%2Fapp.git');
	execFileSync('git', ['init', '-q', '--bare', old], { env });
	const c = createCheckouts({ root, env, stateDir: join(base, 'old-state'), screen, urlFor: () => origin });
	const job = await c.prepare({ jobId: 'b00000000000', address: 'acme/app', branch: 'work' });
	assert.match(git(job.dir, 'rev-parse', '--git-common-dir'), /clones-by-address/);
	await job.finish({});
});

test('a repository the token cannot read is refused by name; a network fault reads otherwise', async () => {
	let status = 404;
	const server = http.createServer((req, res) => { res.writeHead(status, status === 401 ? { 'www-authenticate': 'Basic realm="x"' } : {}); res.end(); });
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const at = `http://127.0.0.1:${server.address().port}`;
	let address = 'acme/hidden', n_ = 0, url = at;
	const make = () => createCheckouts({ root: join(base, `net${n_}`), env, stateDir: join(base, 'net-state'), screen, urlFor: a => `${url}/${a}.git` });
	const ask = () => make().prepare({ jobId: `c0000000000${n_++}`, address, branch: 'work' });
	for (status of [401, 403, 404]) assert.deepEqual(await ask(), { code: 'repo-not-readable', error: 'the GitHub token of this machine cannot read the repository acme/hidden, or there is no such repository' }, String(status));
	status = 500;
	const down = await ask();
	await new Promise(r => { server.closeAllConnections(); server.close(r); });
	for (const r of [down, await ask()]) {
		assert.equal(r.code, undefined);
		assert.match(r.error, /the repository acme\/hidden could not be cloned: .+/);
		assert.doesNotMatch(r.error, /cannot read/);
	}
	// A clone from before does not hide that the token lost the repository.
	const lost = createCheckouts({ root: join(base, 'root'), env, stateDir: join(base, 'state'), screen, urlFor: () => origin,
		exec: (cmd, args, o) => args.includes('fetch') ? { code: 128, stdout: '', stderr: 'remote: Repository not found.' } : exec(cmd, args, o) });
	await (await prepare()).finish({});
	assert.equal((await lost.prepare({ jobId: 'd00000000000', address: 'acme/app', branch: 'work' })).code, 'repo-not-readable');
});

test("a push to the job's branch passes; main, another branch, a delete and a force push are refused", async () => {
	const job = await prepare();
	assert.match(job.brief, /Push branch: work/);
	commit(job.dir, 'b.txt');
	const main = tip('main');
	assert.match(push(job, 'origin', 'HEAD:main').stderr, /only work may be pushed/);
	assert.match(push(job, 'origin', 'HEAD:other').stderr, /only work may be pushed/);
	assert.match(push(job, 'origin', ':work').stderr, /deleting work is not allowed/);
	assert.notEqual(push(job, origin + '/', 'HEAD:work').status, 0);
	assert.equal(push(job, 'origin', 'HEAD:work').status, 0);
	assert.equal(tip('work'), git(job.dir, 'rev-parse', 'HEAD'));
	git(job.dir, 'reset', '-q', '--hard', 'HEAD~1');
	commit(job.dir, 'c.txt');
	assert.match(push(job, '--force', 'origin', 'HEAD:work').stderr, /force push/);
	assert.equal(tip('main'), main);
	await job.finish({});
	assert.equal(existsSync(job.dir), false);
});

test('main is read-only', async () => {
	const job = await prepare({ branch: 'main' });
	commit(job.dir, 'm.txt');
	const before = tip('main');
	const done = await job.finish({});
	assert.match(done.pushRefused, /pushing to main is not allowed/);
	assert.equal(done.patch, undefined);
	assert.equal(tip('main'), before);
});

test("a stopped job's edits reach its branch, and the second job reuses the clone", async () => {
	const job = await prepare();
	writeFileSync(join(job.dir, 'left.txt'), 'left\n');
	const done = await job.finish({ stopped: true });
	assert.equal(done.pushRefused, undefined, done.note);
	assert.equal(done.saved, tip('work'));
	assert.equal(git(origin, 'log', '-1', '--format=%s', 'work'), WIP_SUBJECT);
	assert.equal(calls.filter(a => a.includes('clone')).length, 1);
});

test('commits are replayed on a branch that moved while the job ran', async () => {
	const job = await prepare();
	commit(job.dir, 'mine.txt');
	git(seed, 'fetch', '-q', 'origin'); git(seed, 'reset', '-q', '--hard', 'origin/work'); commit(seed, 'theirs.txt'); git(seed, 'push', '-q', 'origin', 'HEAD:work');
	const done = await job.finish({});
	assert.deepEqual([done.pushRefused, done.saved], [undefined, tip('work')], 'the id after the replay');
	assert.match(git(origin, 'ls-tree', '--name-only', 'work'), /mine\.txt[\s\S]*theirs\.txt/);
});

test("the screen refuses with no patch; the repository's own check refuses with one", async () => {
	const screened = await prepare({ listFile: 'blocked' });
	commit(screened.dir, 's.txt');
	const before = tip('work');
	const no = await screened.finish({});
	assert.match(no.pushRefused, /screened out/);
	assert.equal(no.patch, undefined);
	assert.deepEqual([no.saved, no.nothing], [null, undefined]);
	assert.match(no.unsaved, /screened out/);
	const job = await prepare();
	mkdirSync(join(job.dir, 'worker'));
	writeFileSync(join(job.dir, 'worker', 'prepush.mjs'), "console.log('prepush: 1 fault(s)'); process.exit(1);\n");
	git(job.dir, 'add', '-A'); git(job.dir, 'commit', '-qm', 'check');
	const done = await job.finish({});
	assert.match(done.pushRefused, /repository's own pre-push check/);
	assert.match(done.patch, /Subject: \[PATCH\] check/);
	assert.equal(tip('work'), before);
});

test('a save is said only for work origin holds; edits that cannot be committed give the reason', async () => {
	const { saved, nothing } = await (await prepare()).finish({ stopped: true });
	assert.deepEqual([saved, nothing], [null, true]);
	const pushed = await prepare();
	commit(pushed.dir, 'pushed.txt');
	assert.equal(push(pushed, 'origin', 'HEAD:work').status, 0);
	assert.equal((await pushed.finish({ stopped: true })).nothing, true, 'the job pushed all of it');
	const before = tip('work');
	const broken = await prepare();
	writeFileSync(join(broken.dir, 'left.txt'), 'left again\n');
	failCommit = true;
	const no = await broken.finish({ stopped: true });
	failCommit = false;
	assert.deepEqual([no.saved, no.nothing], [null, undefined]);
	assert.match(no.unsaved, /could not be committed: no room/);
	assert.equal(tip('work'), before);
	const own = await prepare();
	writeFileSync(join(own.dir, 'junk.txt'), 'junk\n');
	const ended = await own.finish({});
	assert.deepEqual([ended.saved, ended.nothing, ended.note], [null, undefined, undefined]);
	assert.match(ended.unsaved, /ended by itself and left edits/);
});

test('sweep leaves the folders of a job that another live receiver runs', async () => {
	const job = await prepare();
	const second = createCheckouts({ root: join(base, 'root'), env, stateDir: join(base, 'state'), screen, urlFor: () => origin });
	await second.sweep();
	assert.equal(existsSync(job.dir), true);
	assert.equal(readdirSync(join(base, 'state', 'hooks')).includes(job.dir.split('/').pop()), true);
	await job.finish({});
});

test('sweep removes what a dead process left', async () => {
	const job = await prepare();
	const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
	writeFileSync(join(base, 'state', 'hooks', job.dir.split('/').pop(), 'owner.pid'), gone);
	const fresh = createCheckouts({ root: join(base, 'root'), env, stateDir: join(base, 'state'), screen, urlFor: () => origin });
	await fresh.sweep();
	assert.equal(existsSync(job.dir), false);
	assert.deepEqual(readdirSync(join(base, 'state', 'hooks')), []);
});

test('a commit that the screen would refuse is stopped on the job machine, naming the file and never the word', async () => {
	const taboo = 'zzprivate' + 'word';
	const guard = join(base, 'taboo-screen.mjs');
	// A made-up screen: it reads the files of the commit it is given and refuses one that holds the made-up word.
	writeFileSync(guard, `import { execFileSync } from 'node:child_process';
export const screen = async ({ lines }) => {
	const sha = lines.split(' ')[1];
	const tree = execFileSync('git', ['ls-tree', '-r', sha], { encoding: 'utf8' }).split('\\n').filter(Boolean);
	const bad = tree.filter(l => execFileSync('git', ['cat-file', 'blob', l.split(/\\s+/)[2]], { encoding: 'utf8' }).includes(${JSON.stringify(taboo)}));
	return bad.length ? { code: 1, why: 'refused: private-word x' + bad.length + ' ${taboo}' } : { code: 0 };
};
`);
	const c = createCheckouts({ root: join(base, 'pc'), env, stateDir: join(base, 'pc-state'), screen: guard, urlFor: () => origin });
	const job = await c.prepare({ jobId: 'c00000000000', address: 'acme/app', branch: 'work' });
	const run = (...a) => spawnSync('git', ['-C', job.dir, ...a], { env: { ...env, ...job.env }, encoding: 'utf8' });
	writeFileSync(join(job.dir, 'fine.md'), 'fine\n');
	writeFileSync(join(job.dir, 'page.md'), `a page about ${taboo}\n`);
	run('add', '-A');
	const refused = run('commit', '-qm', 'page');
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /page\.md/);
	assert.doesNotMatch(refused.stderr, /fine\.md/);
	assert.ok(!(refused.stdout + refused.stderr).includes(taboo), 'the word is said nowhere');
	// Taken out of the file, the same commit goes through, and its push passes.
	writeFileSync(join(job.dir, 'page.md'), 'a page\n');
	run('add', '-A');
	assert.equal(run('commit', '-qm', 'page').status, 0);
	assert.equal(push(job, 'origin', 'HEAD:work').status, 0);
	await job.finish({});
});
