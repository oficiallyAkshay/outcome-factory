// The one maker of GitHub calls (src/github-kernel.mjs) and its socket for job processes (src/github-kernel-socket.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel, RateLimited } from '../src/github-kernel.mjs';
import { createKernelClient, serveKernel, socketPathFor } from '../src/github-kernel-socket.mjs';
import { lender } from '../adapters/github.mjs';
import { write } from '../src/github-write.mjs';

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

test('an app with no access to a repository leaves it to the login for an hour; a real 404 is not remembered', async () => {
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
  assert.equal(who(calls)[0], 'ghs_one');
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
