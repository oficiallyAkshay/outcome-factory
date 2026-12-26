import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckouts, WIP_SUBJECT } from '../cell/receiver/checkout.mjs';
import { exec } from '../cell/receiver/lib.mjs';

const base = mkdtempSync(join(tmpdir(), 'cell checkout-'));
test.after(() => rmSync(base, { recursive: true, force: true }));
const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid', CELL_REPOS: '{"app":"acme/app"}' };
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
const prepare = async (o = {}) => checkouts.prepare({ jobId: (++n).toString(16).padStart(12, '0'), repo: 'app', branch: 'work', ...o });
const push = (job, ...args) => spawnSync('git', ['-C', job.dir, 'push', ...args], { env: { ...env, ...job.env }, encoding: 'utf8' });
const commit = (dir, file) => { writeFileSync(join(dir, file), `${file}\n`); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', file); };
const tip = branch => git(origin, 'rev-parse', branch);

test('an unlisted repository is refused in the words the engine reads', async () => {
	assert.deepEqual(await prepare({ repo: 'nope' }), { code: 'repo-not-listed', error: 'repo must be one of app' });
	assert.deepEqual(checkouts.names(), ['app']);
	assert.equal(existsSync(join(base, 'root', 'clones')), false);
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

test('sweep removes what a dead process left', async () => {
	const job = await prepare();
	const fresh = createCheckouts({ root: join(base, 'root'), env, stateDir: join(base, 'state'), screen, urlFor: () => origin });
	await fresh.sweep();
	assert.equal(existsSync(job.dir), false);
	assert.deepEqual(readdirSync(join(base, 'state', 'hooks')), []);
});
