// The one maker of GitHub calls (src/github-kernel.mjs) and its socket for job processes (src/github-kernel-socket.mjs).
import { forget } from '../src/refused-call.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel, RateLimited } from '../src/github-kernel.mjs';
import { createKernelClient, serveKernel, socketPathFor, SOCKET_ENV } from '../src/github-kernel-socket.mjs';
import { lender } from '../adapters/github.mjs';
import { write } from '../src/github-write.mjs';
import engine from '../src/engine.mjs';
import { processKernel } from '../src/github-process.mjs';
import { open } from '../src/db.mjs';

const RESET = Math.floor(Date.now() / 1000) + 3600;
const answer = (body, { status = '200 OK', etag = '"a"', remaining = 4000, resource = 'core' } = {}) =>
  `HTTP/2.0 ${status}\nEtag: ${etag}\nAccess-Control-Expose-Headers: Retry-After, X-RateLimit-Limit\nX-Ratelimit-Remaining: ${remaining}\nX-Ratelimit-Reset: ${RESET}\nX-Ratelimit-Resource: ${resource}\n\n${typeof body === 'string' ? body : JSON.stringify(body)}`;
// The error of `gh`, as adapters/exec.mjs makes it.
const fault = (status, words, extra) => {
  const out = answer({ message: words }, { status, ...extra });
  return Object.assign(new Error(`gh exited 1: ${out}\ngh: ${words}`), { out, err: `gh: ${words}\n`, code: 1 });
};
const notModified = () => fault('304 Not Modified', 'HTTP 304');
const spent = () => fault('403 Forbidden', 'API rate limit exceeded (HTTP 403)', { remaining: 0 });
const temp = t => { const d = mkdtempSync(join(tmpdir(), 'of-gk-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const kv = () => { const m = new Map(); return { kv: (k, v) => (v === undefined ? m.get(k) ?? null : void m.set(k, v)), kvKeys: p => [...m.keys()].filter(k => k.startsWith(p)).sort(), kvDelete: k => m.delete(k) }; };

// says(args, token): what GitHub answers. pool: the tokens the pool lends, in turn (the next one after a spent report). null: no pool.
function world(says, { pool = null, ...more } = {}) {
  const calls = [], reports = [];
  let at = 0;
  const run = async (cmd, args, opts) => {
    if (cmd === 'pool') {
      if (args[0] === 'report') { reports.push(args.slice(1)); if (args[3] === '0') at++; return ''; }
      const token = pool[Math.min(at, pool.length - 1)];
      return JSON.stringify({ secret: token, lease: `L-${token}`, lease_ends_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    const token = opts?.env?.GH_TOKEN ?? 'login';
    calls.push(`${token}: ${args.join(' ')}`);
    return says(args, token);
  };
  const lend = pool ? lender({ lend: ['pool', 'lend'], report: ['pool', 'report'], run }) : undefined;
  return { calls, reports, kernel: createKernel({ run, lend, ...more }) };
}
const who = calls => calls.map(c => c.split(':')[0]);

test('the same read asked twice at once is one call; a write between them makes a new read', async () => {
  const { kernel, calls } = world(async () => answer({ n: 1 }));
  const [a, b] = await Promise.all([kernel.gh(['api', 'repos/o/r/pulls/1']), kernel.gh(['api', 'repos/o/r/pulls/1'])]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
  await kernel.gh(['api', 'repos/o/r/pulls/1']);
  assert.equal(calls.length, 2, 'a later read is asked again');
});

test('each sign-in is asked with its own ETag, and a 304 gives the kept answer and costs nothing', async t => {
  const keepDir = temp(t), db = kv();
  const says = (args, token) => { if (args.includes(`If-None-Match: "${token}"`)) throw notModified(); return answer({ n: 1 }, { etag: `"${token}"` }); };
  const one = world(says, { pool: ['ghs_one'], keepDir, db });
  const first = await one.kernel.get('repos/o/r/pulls/1');
  assert.deepEqual([first.status, first.changed, first.body], [200, true, { n: 1 }]);
  const again = await one.kernel.get('repos/o/r/pulls/1');
  assert.deepEqual([again.status, again.changed, again.body], [304, false, { n: 1 }]);
  assert.equal(one.calls[1], 'ghs_one: api -i repos/o/r/pulls/1 -H If-None-Match: "ghs_one"');
  const two = world(says, { pool: ['ghs_two'], keepDir });
  const other = await two.kernel.get('repos/o/r/pulls/1');
  assert.equal(two.calls[0], 'ghs_two: api -i repos/o/r/pulls/1', 'another app gets no ETag of the first');
  assert.deepEqual([other.status, other.changed], [200, false]);
  const { total, counted, notModified: free, by } = one.kernel.counts();
  assert.deepEqual([total, counted, free], [2, 1, 1]);
  assert.deepEqual(by['pr|lent'], { calls: 2, notModified: 1 });
  one.kernel.close();
  assert.deepEqual(JSON.parse(db.kv(db.kvKeys('github:calls:')[0]))['pr|lent'], { calls: 2, notModified: 1 });
});

test('a commit named by its full id is read once, also after a restart; its checks are read each time', async t => {
  const keepDir = temp(t), sha = 'a'.repeat(40);
  const one = world(() => answer({ sha }), { keepDir });
  await one.kernel.get(`repos/o/r/commits/${sha}`);
  await one.kernel.get(`repos/o/r/compare/${sha}...${'b'.repeat(40)}`);
  const two = world(() => answer({ sha }), { keepDir });
  assert.equal((await two.kernel.get(`repos/o/r/commits/${sha}`)).changed, false);
  await two.kernel.get(`repos/o/r/compare/${sha}...${'b'.repeat(40)}`);
  assert.equal(two.calls.length, 0);
  await two.kernel.get(`repos/o/r/commits/${sha}/check-runs?per_page=100`);
  await two.kernel.get(`repos/o/r/commits/${sha}/status`);
  assert.equal(two.calls.length, 2);
});

test('a spent app gives way to another app, then to RateLimited, never to the login', async () => {
  const { kernel, calls, reports } = world((args, token) => { if (token === 'ghs_one') throw spent(); if (args[2].endsWith('/2')) throw spent(); return answer({ n: 1 }); }, { pool: ['ghs_one', 'ghs_two'] });
  assert.deepEqual((await kernel.get('repos/o/r/pulls/1')).body, { n: 1 });
  assert.deepEqual(who(calls), ['ghs_one', 'ghs_two']);
  await assert.rejects(kernel.get('repos/o/r/pulls/2'), e => e instanceof RateLimited && e.github && e.retryAt === RESET * 1000);
  await assert.rejects(kernel.get('repos/o/r/pulls/3'), RateLimited);
  assert.ok(!who(calls).includes('login'));
  await new Promise(ok => setImmediate(ok));
  assert.ok(reports.some(r => r[0] === 'L-ghs_one' && r[2] === '0'), 'the pool is told');
});

test('an app low on calls by its headers is not asked again before the reset', async () => {
  const { kernel, calls } = world((args, token) => answer({}, { remaining: token === 'ghs_one' ? 50 : 4000 }), { pool: ['ghs_one', 'ghs_two'] });
  await kernel.get('repos/o/r/pulls/1');
  await kernel.get('repos/o/r/pulls/2');
  assert.deepEqual(who(calls), ['ghs_one', 'ghs_two']);
});

test('an app with no access to a repository leaves it to the login until an engine start or Try again; a real 404 is not remembered', async () => {
  let t = Date.now();
  const { kernel, calls } = world((args, token) => {
    if (args[2].startsWith('repos/o/closed') && token !== 'login') throw fault('404 Not Found', 'Not Found (HTTP 404)');
    if (args[2].endsWith('/missing')) throw fault('404 Not Found', 'Not Found (HTTP 404)');
    return answer({});
  }, { pool: ['ghs_one'], now: () => t });
  await kernel.get('repos/o/closed/pulls/1');
  await kernel.get('repos/o/closed/pulls/2');
  assert.deepEqual(who(calls), ['ghs_one', 'login', 'login']);
  calls.length = 0;
  await assert.rejects(kernel.get('repos/o/r/missing'), e => e.status === 404 && e.lentTried && e.signIn === 'login' && !/Retry-After|X-Ratelimit/i.test(e.message) && !e.rateLimited && !e.retryAt);
  await kernel.get('repos/o/r/pulls/1');
  assert.deepEqual(who(calls), ['ghs_one', 'login', 'ghs_one']);
  t += 3_600_001;
  calls.length = 0;
  await kernel.get('repos/o/closed/pulls/3');
  assert.equal(who(calls)[0], 'login', 'a refused sign-in is not tried again on a timer');
  calls.length = 0;
  await forget({ kvDelete: () => 1, kv: () => null }, 'x', 'y');
  await kernel.get('repos/o/closed/pulls/4');
  assert.equal(who(calls)[0], 'ghs_one', 'Try again lets it be tried once');
});

test('with no pool the login reads; a write is sent once and only with the login', async () => {
  const { kernel, calls } = world(args => { if (args[0] === 'pr') throw new Error('gh exited 1: HTTP 502'); return answer({}); });
  await kernel.get('repos/o/r');
  await assert.rejects(write(null, 'pr.edit', 'k', () => kernel.gh(['pr', 'edit', '1', '--body', 'x'], { repo: 'o/r' })), /502/);
  assert.deepEqual(calls, ['login: api -i repos/o/r', 'login: pr edit 1 --body x --repo o/r']);
  assert.equal(kernel.counts().by['write:pr.edit|login'].calls, 1);
});

test('a merge goes with the merge token; refused for access it goes on with the login and says so', async () => {
  const calls = [], notes = [];
  const lendMerge = async () => ({ token: 'ghs_merge', run: async () => { calls.push('merge'); throw new Error('gh exited 1: Resource not accessible by integration ghs_merge'); } });
  const kernel = createKernel({ run: async () => { calls.push('login'); return 'ok'; }, lendMerge });
  assert.equal(await kernel.gh(['pr', 'merge', '1', '--squash'], { repo: 'o/r', merge: true, onNote: n => notes.push(n) }), 'ok');
  assert.deepEqual([calls, notes], [['merge', 'login'], ['merge-no-access']]);
});

test('no command that prints a token or sends it elsewhere is run', async () => {
  const { kernel, calls } = world(() => '');
  for (const args of [['auth', 'token'], ['api', 'repos/o/r', '--verbose'], ['api', '--hostname', 'x.test', 'user'], ['api', 'https://x.test/a']])
    await assert.rejects(kernel.gh(args), /not a command the engine runs/);
  assert.equal(calls.length, 0);
});

test('over the socket: the answer, every error field, no token, mode 0600, and a live socket is not taken', async t => {
  const path = join(temp(t), 'github.sock');
  const { kernel } = world((args, token) => {
    if (args[2].endsWith('/bad')) throw Object.assign(new Error(`gh exited 1: boom ${token}`), { out: `o ${token}`, err: `e ${token}`, code: 1, timedOut: true });
    if (args[2].endsWith('/spent')) throw spent();
    return answer({ n: 1 });
  }, { pool: ['ghs_secret'] });
  const server = await serveKernel(kernel, path);
  t.after(() => server.close());
  assert.equal(statSync(path).mode & 0o777, 0o600);
  await assert.rejects(serveKernel(kernel, path), /another engine/);
  const client = createKernelClient(path);
  assert.equal(await client.gh(['api', 'repos/o/r']), '{"n":1}');
  assert.deepEqual((await client.get('repos/o/r')).body, { n: 1 });
  await assert.rejects(client.gh(['api', 'repos/o/r/bad']), e => {
    assert.ok(!JSON.stringify([e.message, e.out, e.err, e.stack]).includes('ghs_secret'));
    assert.deepEqual([e.out, e.err, e.code, e.timedOut, e.kind, e.signIn], ['o ***', 'e ***\n'.trim(), 1, true, 'transient', 'lent']);
    return /boom \*\*\*/.test(e.message);
  });
  await assert.rejects(client.get('repos/o/r/spent'), e => e instanceof RateLimited && e.rateLimited && e.github && e.retryAt === RESET * 1000);
});

test('a socket left by a dead engine is removed; a file in its place is left', async t => {
  const dir = temp(t), path = join(dir, 'github.sock');
  writeFileSync(path, 'x');
  await assert.rejects(serveKernel({}, path), /not a socket/);
  assert.equal(socketPathFor(join(dir, 'work.db')), path);
  const long = socketPathFor(join(dir, 'x'.repeat(120), 'work.db'));
  assert.ok(Buffer.byteLength(long) <= 100 && long === socketPathFor(join(dir, 'x'.repeat(120), 'work.db')));
});

test('an engine that restarts in the middle of a read: the read is asked of the next one; a write is not sent again', async t => {
  const path = join(temp(t), 'github.sock');
  let started, writes = 0;
  const hang = () => new Promise(() => {});
  const asked = () => new Promise(ok => { started = ok; });
  const old = await serveKernel({ gh: () => { started(); return hang(); } }, path);
  const client = createKernelClient(path);
  let waiting = asked();
  const read = client.gh(['api', 'repos/o/r']);
  await waiting;
  await old.close(10);
  const next = await serveKernel({ gh: async args => { if (args[0] === 'pr') { writes++; started(); return hang(); } return 'new'; } }, path);
  assert.equal(await read, 'new');
  waiting = asked();
  const written = client.gh(['pr', 'edit', '1', '--body', 'x']);
  const failed = assert.rejects(written, e => e.github && e.retryAt > 0 && /may have been made/.test(e.message));
  await waiting;
  await next.close(10);
  await failed;
  assert.equal(writes, 1);
  await assert.rejects(createKernelClient(path, { wait: 300 }).gh(['api', 'repos/o/r']), e => e.github && e.retryAt > 0 && e.kind === 'transient');
});

test('a refusal that says no call is left is a spent limit, whatever its words', async () => {
  const out = `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${Math.floor(Date.now() / 1000) + 600}\r\n\r\n{"message":"Forbidden"}`;
  const kernel = createKernel({ run: async () => { throw Object.assign(new Error('gh exited 1: gh: HTTP 403'), { out, err: 'gh: HTTP 403' }); }, log: () => {} });
  await assert.rejects(kernel.gh(['api', 'repos/o/r']), e => e.retryAt > Date.now() && e.github === true);
  kernel.close();
});

test('a read with the login says GH_POOL=off, so a gh wrapper never answers it as an app; a lent read does not', async () => {
  const envs = [];
  const run = async (cmd, args, opts) => { envs.push(opts.env ?? {}); return answer({}); };
  const kernel = createKernel({ run });
  await kernel.get('repos/o/r');
  await kernel.gh(['pr', 'view', '1'], { repo: 'o/r' });
  await write(null, 'pr.edit', 'k', () => kernel.gh(['pr', 'edit', '1', '--body', 'x'], { repo: 'o/r' }));
  assert.deepEqual(envs.map(e => e.GH_POOL), ['off', 'off', undefined]);
  envs.length = 0;
  const lend = async () => ({ token: 'ghs_one', run: (cmd, args, opts) => run(cmd, args, { ...opts, env: { ...opts.env, GH_TOKEN: 'ghs_one' } }) });
  await createKernel({ run, lend }).get('repos/o/r');
  assert.equal(envs[0].GH_POOL, undefined);
});

const secondary = (extra = {}) => fault('403 Forbidden', 'You have exceeded a secondary rate limit (HTTP 403)', extra);

test('a secondary limit holds that sign-in for a short, growing time; the hourly budget is not taken as spent', async () => {
  let t = Date.now(), refuse = false;
  const { kernel, calls } = world(args => { if (refuse) throw args.includes('-X') ? Object.assign(new Error('gh exited 1: You have exceeded a secondary rate limit (HTTP 403)'), { code: 1 }) : secondary(); return answer({}); }, { now: () => t });
  await kernel.get('repos/o/r/pulls/1'); // notes 4000 left and a reset in an hour
  refuse = true;
  const first = t;
  await assert.rejects(write(null, 'pr.merge', 'k', () => kernel.gh(['api', '-X', 'PUT', 'repos/o/r/pulls/1/merge'])), e => e.retryAt === first + 60_000);
  await assert.rejects(kernel.get('repos/o/r/pulls/2'), e => e instanceof RateLimited && e.retryAt === first + 60_000);
  assert.equal(calls.length, 2, 'nothing goes out while held');
  t += 60_001;
  await assert.rejects(kernel.get('repos/o/r/pulls/2'), e => e.retryAt === t + 120_000);
  t += 120_001;
  refuse = false;
  await kernel.get('repos/o/r/pulls/2');
  refuse = true;
  await assert.rejects(kernel.get('repos/o/r/pulls/3'), e => e.retryAt === t + 60_000, 'a good answer ends the growth');
});

test('refusals of calls sent together are one: the pause grows only for a call sent after it ended', async () => {
  let t = Date.now(), after = '', free;
  const gate = () => new Promise(ok => { free = ok; });
  let open = gate();
  const refuse = () => { const e = secondary(); e.out = e.out.replace('\n', `\n${after}`); return e; };
  const { kernel } = world(async () => { await open; throw refuse(); }, { now: () => t });
  const burst = n => Array.from({ length: n }, (_, i) => kernel.get(`repos/o/r/pulls/${i}`).then(() => assert.fail('refused'), e => e.retryAt));
  let all = burst(6);
  free();
  assert.deepEqual(await Promise.all(all), Array(6).fill(t + 60_000));
  t += 60_001;
  open = gate(); all = burst(6); free();
  assert.deepEqual(await Promise.all(all), Array(6).fill(t + 120_000), 'the next burst is one repeat');
  t += 120_001;
  open = gate(); all = burst(1);
  const [late] = all;
  after = 'Retry-After: 300\n';
  free();
  assert.equal(await late, t + 300_000, 'the time GitHub names');
});

test('a late refusal of the same burst moves the end only to a later time GitHub names', async () => {
  let t = Date.now();
  const frees = [];
  const { kernel } = world(() => new Promise((_, no) => frees.push(after => { const e = secondary(); if (after) e.out = e.out.replace('\n', `\nRetry-After: ${after}\n`); no(e); })), { now: () => t });
  const ends = [1, 2, 3, 4].map(i => kernel.get(`repos/o/r/pulls/${i}`).then(() => assert.fail('refused'), e => e.retryAt));
  frees[0](90); assert.equal(await ends[0], t + 90_000);
  frees[1](30); assert.equal(await ends[1], t + 90_000);
  frees[2](200); assert.equal(await ends[2], t + 200_000);
  t += 200_001;
  frees[3](); assert.equal(await ends[3], t + 60_000, 'one that comes after the end holds again, no longer than the first');
});

test('a secondary limit on a lent token keeps its Retry-After, reports nothing spent to the pool and never asks the login', async () => {
  let t = Date.now();
  const out = `HTTP/2.0 429 X\nRetry-After: 90\nX-Ratelimit-Remaining: 4000\nX-Ratelimit-Reset: ${RESET}\n\n{}`;
  const { kernel, calls, reports } = world(() => { throw Object.assign(new Error('gh exited 1: gh: HTTP 429'), { out, err: 'gh: HTTP 429', code: 1 }); }, { pool: ['ghs_one', 'ghs_two'], now: () => t });
  await assert.rejects(kernel.get('repos/o/r/pulls/1'), e => e instanceof RateLimited && e.retryAt === t + 90_000);
  await assert.rejects(kernel.get('repos/o/r/pulls/2'), e => e.retryAt === t + 90_000);
  await new Promise(ok => setImmediate(ok));
  assert.deepEqual([who(calls), reports.filter(r => r[2] === '0')], [['ghs_one'], []]);
});

test('a pool command that fails is its own fault, with one alarm; the login does not read, and a merge still goes on with it', async () => {
  let broken = true;
  const raised = new Map(), db = { ...kv(), alarm: a => raised.set(a.key, a.text), clearAlarm: k => raised.delete(k) };
  const run = async () => answer({});
  const lend = async () => { if (broken) throw Object.assign(new Error('the pool command `pool lend` failed: spawn pool ENOENT'), { kind: 'transient' }); return { token: 'ghs_one', run }; };
  const calls = [];
  const kernel = createKernel({ run: async (...a) => { calls.push(a); return 'ok'; }, lend, lendMerge: lend, db });
  await assert.rejects(kernel.get('repos/o/r'), e => /pool lend/.test(e.message) && !(e instanceof RateLimited) && e.kind === 'transient' && e.github && e.retryAt > Date.now());
  assert.equal(calls.length, 0);
  assert.deepEqual([...raised.keys()], ['engine:config:github-pool']);
  assert.match(raised.get('engine:config:github-pool'), /pool lend/);
  assert.equal(await kernel.gh(['pr', 'merge', '1'], { repo: 'o/r', merge: true }), 'ok');
  assert.match(raised.get('engine:config:github-merge-pool'), /the login merges.*pool lend/);
  broken = false;
  await kernel.get('repos/o/r');
  assert.deepEqual([...raised.keys()], ['engine:config:github-merge-pool'], 'a good read ends the alarm of the reads only');
  await kernel.gh(['pr', 'merge', '2'], { repo: 'o/r', merge: true });
  assert.equal(raised.size, 0);
});

test('a broken merge pool keeps its one alarm while reads go on: no read clears it', async () => {
  const told = [], db = { ...kv(), alarm: a => told.push(['raise', a.key, a.text]), clearAlarm: k => told.push(['clear', k]) };
  const lend = async () => ({ token: 'ghs_one', run: async () => answer({}) });
  const lendMerge = async () => { throw new Error('spawn merges ENOENT'); };
  const kernel = createKernel({ run: async () => 'merged', lend, lendMerge, db });
  for (let i = 1; i < 4; i++) {
    assert.equal(await kernel.gh(['pr', 'merge', `${i}`], { repo: 'o/r', merge: true }), 'merged');
    await kernel.get(`repos/o/r/pulls/${i}`);
  }
  const mine = told.filter(x => x[1] === 'engine:config:github-merge-pool');
  assert.deepEqual(mine.map(x => x[0]), ['raise', 'raise', 'raise']);
  assert.ok(mine.every(x => /the login merges/.test(x[2]) && !/reads wait/.test(x[2])));
  assert.deepEqual(told.filter(x => x[1] === 'engine:config:github-pool'), [['clear', 'engine:config:github-pool']], 'only what the last engine left is cleared');
});

test('a pool with no room says until when, and the read waits for that time', async () => {
  const lend = async () => null;
  lend.until = Date.now() + 600_000;
  const kernel = createKernel({ run: async () => assert.fail('no call'), lend });
  await assert.rejects(kernel.get('repos/o/r'), e => e instanceof RateLimited && e.retryAt === lend.until);
});

// A lender of its own: the tokens in turn, the next one after a dead report.
function lending(says, tokens) {
  const calls = [], dead = [];
  let at = 0;
  const lend = async () => {
    const token = tokens[Math.min(at, tokens.length - 1)];
    return { token, run: async () => { calls.push(token); return says(token); }, dead: t => { dead.push(t); at++; } };
  };
  return { calls, dead, lend, run: async () => { calls.push('login'); return says('login'); } };
}
const refused = () => fault('401 Unauthorized', 'Bad credentials (HTTP 401)');

test('a lent token answered 401 is dropped and a fresh one asked; when that one is refused too a read waits and a merge goes with the login', async () => {
  const one = lending(t => { if (t === 'ghs_old') throw refused(); return answer({}); }, ['ghs_old', 'ghs_new']);
  const kernel = createKernel({ run: one.run, lend: one.lend });
  await kernel.get('repos/o/r/pulls/1');
  await kernel.get('repos/o/r/pulls/2');
  assert.deepEqual([one.calls, one.dead], [['ghs_old', 'ghs_new', 'ghs_new'], ['ghs_old']]);
  const two = lending(t => { if (t !== 'login') throw refused(); return answer({}); }, ['ghs_a', 'ghs_b']);
  await assert.rejects(createKernel({ run: two.run, lend: two.lend }).get('repos/o/r/pulls/1'), e => e.github && e.kind === 'transient' && e.retryAt > Date.now() && !(e instanceof RateLimited));
  assert.deepEqual([two.calls, two.dead], [['ghs_a', 'ghs_b'], ['ghs_a', 'ghs_b']]);
  const merge = lending(t => { if (t !== 'login') throw new Error('gh exited 1: gh: Bad credentials (HTTP 401)'); return 'merged'; }, ['ghs_a', 'ghs_b']);
  assert.equal(await createKernel({ run: merge.run, lendMerge: merge.lend }).gh(['pr', 'merge', '1'], { merge: true }), 'merged');
  assert.deepEqual(merge.calls, ['ghs_a', 'ghs_b', 'login']);
  const three = lending(t => { if (t === 'ghs_old') throw new Error('gh exited 1: gh: Bad credentials (HTTP 401)'); return 'merged'; }, ['ghs_old', 'ghs_new']); // a `gh pr` prints no headers
  assert.equal(await createKernel({ run: three.run, lendMerge: three.lend }).gh(['pr', 'merge', '1'], { merge: true }), 'merged');
  assert.deepEqual([three.calls, three.dead], [['ghs_old', 'ghs_new'], ['ghs_old']]);
});

test('a refused token that the pool lends again gets no call before its lease ends: reads wait, a merge goes with the login', async () => {
  let t = Date.now(), lends = 0, bad = true;
  const end = t + 600_000, calls = [], raised = new Map(), db = { ...kv(), alarm: a => raised.set(a.key, a.text), clearAlarm: k => raised.delete(k) };
  const run = async (cmd, args, opts) => {
    if (cmd === 'pool') { lends++; return JSON.stringify({ secret: 'ghs_bad', lease: 'L', lease_ends_at: new Date(t < end ? end : t + 3_600_000).toISOString() }); }
    const token = opts?.env?.GH_TOKEN ?? 'login';
    calls.push(token);
    if (token !== 'login' && bad) throw refused();
    return answer({});
  };
  const now = () => t, mk = () => lender({ lend: ['pool', 'lend'], run, now }), kernel = createKernel({ run, lend: mk(), lendMerge: mk(), db, now });
  const waits = n => assert.rejects(kernel.get(`repos/o/r/pulls/${n}`), e => e.github && e.kind === 'transient' && e.retryAt > t && e.retryAt <= t + 60_000 && !(e instanceof RateLimited) && !/ghs_bad/.test(e.message));
  for (let i = 1; i < 6; i++) await waits(i);
  assert.deepEqual([calls, lends], [['ghs_bad'], 2], 'one refused call, and the pool is not asked again within the minute');
  assert.match(raised.get('engine:config:github-pool'), /lends a token GitHub refuses \(401\), so reads wait/);
  t += 60_001;
  await waits(6);
  assert.deepEqual([calls, lends], [['ghs_bad'], 3]);
  await kernel.gh(['pr', 'merge', '1'], { repo: 'o/r', merge: true });
  assert.deepEqual(calls, ['ghs_bad', 'login'], 'a merge makes no call with it either');
  assert.match(raised.get('engine:config:github-merge-pool'), /refuses \(401\), so the login merges/);
  bad = false;
  t = end + 1;
  await kernel.get('repos/o/r/pulls/7');
  assert.deepEqual([calls.at(-1), [...raised.keys()]], ['ghs_bad', ['engine:config:github-merge-pool']], 'its lease ended: it is tried again, and a good answer ends the alarm');
});

test('what is simply not there costs one call: 404 from a sign-in that reads the repository, or that the login confirmed', async () => {
  let t = Date.now();
  const gone = () => { throw fault('404 Not Found', 'Not Found (HTTP 404)'); };
  const { kernel, calls } = world(args => (args[2].includes('/variables/') ? gone() : answer({})), { pool: ['ghs_one'], now: () => t });
  const variable = () => assert.rejects(kernel.get('repos/o/r/actions/variables/CI_RUNNER'), e => e.status === 404);
  await variable();
  await variable();
  assert.deepEqual(who(calls), ['ghs_one', 'login', 'ghs_one'], 'the login said 404 too: not asked again this hour');
  calls.length = 0;
  await kernel.get('repos/o/r/pulls/1');
  await assert.rejects(kernel.get('repos/o/r/actions/variables/OTHER'), e => e.status === 404 && e.signIn === 'lent');
  assert.deepEqual(who(calls), ['ghs_one', 'ghs_one']);
});

test('an engine that closes while it sends a large answer sends it whole', async t => {
  const path = join(temp(t), 'github.sock'), big = 'x'.repeat(4_000_000);
  let server, closed;
  server = await serveKernel({ gh: async () => { closed = server.close(5000); await new Promise(ok => setImmediate(ok)); return big; } }, path);
  assert.equal((await createKernelClient(path, { wait: 300 }).gh(['api', 'repos/o/r'])).length, big.length);
  await closed;
});

test('a job hands its one kernel to every caller that is given none, with and without the engine socket', async t => {
  const dir = temp(t), config = join(dir, 'config.json'), db = open(':memory:'), before = { ...process.env };
  t.after(() => { db.close(); for (const k of ['OF_CONFIG', SOCKET_ENV]) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; });
  writeFileSync(config, JSON.stringify({ db: join(dir, 'work.db') }));
  for (const socket of [undefined, socketPathFor(join(dir, 'work.db'))]) {
    if (socket) process.env[SOCKET_ENV] = socket; else delete process.env[SOCKET_ENV];
    const built = await engine({ config, db });
    assert.equal(processKernel(), built.kernel);
  }
});

test('20 reads at once with no token in hand ask the pool once and use one token', async () => {
  let lends = 0;
  const run = async (cmd, args, opts) => { if (cmd !== 'pool') return answer({}); lends++; await new Promise(ok => setImmediate(ok)); return JSON.stringify({ secret: `ghs_${lends}`, lease: 'L', lease_ends_at: new Date(Date.now() + 3_600_000).toISOString() }); };
  const one = createKernel({ run, lend: lender({ lend: ['pool', 'lend'], run }) });
  await Promise.all(Array.from({ length: 20 }, (_, i) => one.get(`repos/o/r/pulls/${i}`)));
  assert.equal(lends, 1);
});

test('a read with a saved ETag that GitHub answers 500 is asked once more without it', async () => {
  const sent = [];
  const says = args => {
    sent.push(args.some(a => /If-None-Match/.test(a)));
    if (args.some(a => /If-None-Match/.test(a))) throw fault('500 Internal Server Error', 'unexpected end of JSON input');
    return answer({ n: 2 }, { etag: '"b"' });
  };
  // seed a saved ETag through a first good read
  let first = true;
  const w2 = world(args => { if (first) { first = false; return answer({ n: 1 }); } return says(args); });
  await w2.kernel.get('repos/o/r/commits/main/check-runs');
  sent.length = 0;
  const got = await w2.kernel.get('repos/o/r/commits/main/check-runs');
  assert.deepEqual(got.body, { n: 2 });
  assert.deepEqual(sent, [true, false]);
});

test('a read that fails both ways is asked twice and no more, and the fault is GitHub\'s', async () => {
  let n = 0, first = true;
  const { kernel } = world(args => { if (first) { first = false; return answer({ n: 1 }); } n++; throw fault('500 Internal Server Error', 'unexpected end of JSON input'); });
  await kernel.get('repos/o/r/commits/main/check-runs');
  await assert.rejects(kernel.get('repos/o/r/commits/main/check-runs'), e => e.github === true);
  assert.equal(n, 2);
});

// The engine's count and GitHub's own count (OSS-6263): GitHub keeps one counter for each sign-in and each budget (core, graphql),
// and counts neither a 304, nor a read of the limits, nor a call it refused as 401, nor a call that never reached it.
test('the count leaves out what GitHub does not count, and shows each sign-in and budget beside the number GitHub gives', async () => {
  const withUsed = (body, resource, used) => answer(body, { resource }).replace('\n\n', `\nX-Ratelimit-Used: ${used}\n\n`);
  const { kernel } = world(async args => {
    if (args.includes('rate_limit')) return answer({ resources: {} });
    if (args.includes('graphql')) return withUsed({ data: {} }, 'graphql', 7);
    if (args.includes('repos/o/r/net')) throw new Error('gh exited 1: dial tcp: i/o timeout');
    if (args.includes('repos/o/r/denied')) throw fault('401 Unauthorized', 'Bad credentials (HTTP 401)');
    return withUsed({ n: 1 }, 'core', 42);
  });
  await kernel.gh(['api', 'repos/o/r/pulls/1']);
  await kernel.gh(['api', 'graphql', '-f', 'query=q']);
  await kernel.gh(['api', 'rate_limit']);
  await assert.rejects(kernel.gh(['api', 'repos/o/r/net']));
  await assert.rejects(kernel.gh(['api', 'repos/o/r/denied']));
  const c = kernel.counts();
  assert.deepEqual([c.total, c.counted, c.notModified, c.unbilled], [5, 2, 0, 3]);
  assert.deepEqual(c.budgets['login|core'], { calls: 4, notModified: 0, unbilled: 3, counted: 1, github: 42, githubStart: 42, githubReset: RESET * 1000 });
  assert.deepEqual(c.budgets['login|graphql'], { calls: 1, notModified: 0, unbilled: 0, counted: 1, github: 7, githubStart: 7, githubReset: RESET * 1000 });
});

test("GitHub's counter is kept at the start and the end of a window, and starts again in a new one", async () => {
  let used = 10, reset = 1000;
  const { kernel } = world(async () => answer({ n: 1 }, { resource: 'core' }).replace(`Reset: ${RESET}`, `Reset: ${reset}`).replace('\n\n', `\nX-Ratelimit-Used: ${used}\n\n`));
  for (const n of [1, 2, 3]) { used = 10 + n; await kernel.gh(['api', `repos/o/r/pulls/${n}`]); }
  let b = kernel.counts().budgets['login|core'];
  assert.deepEqual([b.githubStart, b.github, b.githubReset, b.counted], [11, 13, 1_000_000, 3]);
  used = 1; reset = 5000; await kernel.gh(['api', 'repos/o/r/pulls/9']);
  b = kernel.counts().budgets['login|core'];
  assert.deepEqual([b.githubStart, b.github, b.githubReset], [1, 1, 5_000_000]);
});

test('two lent sign-ins are counted apart', async () => {
  const { kernel } = world(async (_a, token) => answer({ t: token }, { etag: `"${token}"` }), { pool: ['ghs_one'] });
  await kernel.gh(['api', 'repos/o/r/pulls/1']);
  const keys = Object.keys(kernel.counts().budgets);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^lent-[0-9a-f]{6}\|core$/);
  assert.ok(!keys[0].includes('ghs_one'));
});
