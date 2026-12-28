import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));

test('a local run deletes its temp folder and is not repeated on the same code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    mkdirSync(join(dir, 'repo', 'tests'), { recursive: true });
    const seen = join(dir, 'seen');
    writeFileSync(join(dir, 'repo', 'tests', 'a.test.mjs'),
      `import { writeFileSync, mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nwriteFileSync(${JSON.stringify(seen)}, mkdtempSync(tmpdir() + '/left-'));\n`);
    execFileSync('git', ['init', '-q', join(dir, 'repo')]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '1' };
    delete env.OF_TEST_AGAIN;
    const run = () => spawnSync(process.execPath, [runner], { cwd: join(dir, 'repo'), encoding: 'utf8', env });
    assert.equal(run().status, 0);
    assert.equal(existsSync(readFileSync(seen, 'utf8')), false);
    assert.match(run().stdout, /already passed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the isolated list, the shard and the split', async () => {
  const { parseIsolated, shardOf, splitTests } = await import('../scripts/test.mjs');
  const isolated = parseIsolated('# files that run alone\ntests/b.test.mjs  # opens a server\n\n tests/d.test.mjs\n');
  assert.deepEqual([...isolated], ['tests/b.test.mjs', 'tests/d.test.mjs']);
  const files = ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs', 'tests/d.test.mjs', 'tests/e.test.mjs'];
  assert.deepEqual(splitTests(files, isolated), { shared: ['tests/a.test.mjs', 'tests/c.test.mjs', 'tests/e.test.mjs'], alone: ['tests/b.test.mjs', 'tests/d.test.mjs'] });
  const parts = [1, 2, 3].map(p => shardOf(files, `${p}/3`));
  assert.deepEqual(parts.flat().sort(), files);
  assert.deepEqual(parts[0], ['tests/a.test.mjs', 'tests/d.test.mjs']);
  assert.throws(() => shardOf(files, '4/3'), /bad shard/);
});

test('the speed tests are left out only when the run asks for it, and every other file stays', async () => {
  const { SPEED, withoutSpeed } = await import('../scripts/test.mjs');
  const all = ['tests/a.test.mjs', ...SPEED, 'tests/z.test.mjs'];
  assert.deepEqual(withoutSpeed(all, {}), all);
  assert.deepEqual(withoutSpeed(all, { OF_SKIP_SPEED: '' }), all, 'main sets it empty');
  assert.deepEqual(withoutSpeed(all, { OF_SKIP_SPEED: '1' }), ['tests/a.test.mjs', 'tests/z.test.mjs']);
});

test('the files not on the isolated list share one process; a listed file runs in its own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    const pidOf = name => `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'pids'))}, '${name} ' + process.pid + '\\n');\n`;
    for (const n of ['a', 'b', 'c']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), pidOf(n));
    writeFileSync(join(repo, 'tests', 'isolated.txt'), 'tests/c.test.mjs # made-up reason\n');
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '1' };
    const r = spawnSync(process.execPath, [runner, 'tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pid = Object.fromEntries(readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(l => l.split(' ')));
    assert.equal(pid.a, pid.b);
    assert.notEqual(pid.a, pid.c);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with OF_SHARED_PROCS the shared files run in several processes at once, and the chunks hold every file once', async () => {
  const { chunksOf, sharedProcs } = await import('../scripts/test.mjs');
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.deepEqual(chunksOf(files, 3), [['a', 'd', 'g'], ['b', 'e'], ['c', 'f']]);
  assert.deepEqual(chunksOf(['a'], 8), [['a']]);
  assert.equal(sharedProcs({}), 1);
  assert.equal(sharedProcs({ OF_SHARED_PROCS: '6' }), 6);
  assert.equal(sharedProcs({ OF_SHARED_PROCS: 'x' }), 1);
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'pids'))}, '${n} ' + process.pid + ' ' + process.env.TMPDIR + ' ' + process.env.OF_RUN_TMP_ROOT + '\\n');\n`);
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '2' };
    const r = spawnSync(process.execPath, [runner, ...['a', 'b', 'c', 'd'].map(n => `tests/${n}.test.mjs`)], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rows = readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(l => l.split(' '));
    assert.deepEqual(rows.map(r => r[0]).sort(), ['a', 'b', 'c', 'd']);
    assert.ok(new Set(rows.map(r => r[1])).size > 1, 'more than one process ran the files');
    for (const i of [2, 3]) assert.equal(new Set(rows.map(r => r[i])).size, new Set(rows.map(r => r[1])).size, 'each process has its own temp folder and run root');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('processes that run at once have a root of their own for run folders, so an engine in one never sweeps a run of the other', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'roots'))}, process.pid + ' ' + process.env.OF_RUN_TMP_ROOT + '\\n');\n`);
    execFileSync('git', ['init', '-q', repo]);
    const r = spawnSync(process.execPath, [runner], { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '2' } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rows = readFileSync(join(dir, 'roots'), 'utf8').trim().split('\n').map(l => l.split(' '));
    assert.ok(new Set(rows.map(x => x[0])).size > 1, 'more than one process ran');
    assert.equal(new Set(rows.map(x => x[1])).size, new Set(rows.map(x => x[0])).size, 'one root for each process');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a file on the timed list runs after every other file, one at a time, each in its own process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo'), log = join(dir, 'log');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    const timed = name => `import { appendFileSync } from 'node:fs';\nconst at = () => appendFileSync(${JSON.stringify(log)}, '${name} ' + process.pid + ' ' + Date.now() + '\\n');\n`
      + 'at();\nawait new Promise(r => setTimeout(r, 300));\nat();\n';
    for (const n of ['t1', 'a', 't2', 'b']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), timed(n));
    writeFileSync(join(repo, 'tests', 'timed.txt'), '# made-up list\ntests/t1.test.mjs # a time limit\ntests/t2.test.mjs\n');
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '1' };
    const r = spawnSync(process.execPath, [runner, ...['t1', 'a', 't2', 'b'].map(n => `tests/${n}.test.mjs`)], { cwd: repo, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rows = readFileSync(log, 'utf8').trim().split('\n').map(l => l.split(' '));
    const span = n => { const t = rows.filter(x => x[0] === n).map(x => Number(x[2])); return [Math.min(...t), Math.max(...t)]; };
    const pid = n => rows.find(x => x[0] === n)[1];
    assert.equal(pid('a'), pid('b'), 'the other files still share one process');
    assert.equal(new Set([pid('a'), pid('t1'), pid('t2')]).size, 3, 'each timed file has its own process');
    const [a, b, t1, t2] = ['a', 'b', 't1', 't2'].map(span), done = Math.max(a[1], b[1]);
    assert.ok(t1[0] >= done && t2[0] >= done, 'the timed files start after every other file ended');
    assert.ok(t1[1] <= t2[0] || t2[1] <= t1[0], 'the timed files never run at the same time');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const sandbox = (files, env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'tests'), { recursive: true });
  for (const [n, body] of Object.entries(files)) writeFileSync(join(repo, 'tests', n), body);
  execFileSync('git', ['init', '-q', repo]);
  return { dir, repo, env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '1', ...env } };
};

test('a test that never ends fails at the time limit and the run ends', () => {
  const { dir, repo, env } = sandbox({
    'hang.test.mjs': "import test from 'node:test';\ntest('hangs', () => new Promise(() => setInterval(() => {}, 1000)));\n",
  }, { OF_TEST_TIMEOUT: '500' });
  try {
    const t = Date.now();
    const r = spawnSync(process.execPath, [runner, 'tests/hang.test.mjs'], { cwd: repo, encoding: 'utf8', env, timeout: 30000 });
    assert.notEqual(r.status, 0, r.stdout);
    assert.equal(r.signal, null);
    assert.ok(Date.now() - t < 25000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A process is alive when signal 0 reaches it and, on Linux, its status file is there and is not a zombie.
// A status file that is gone after the signal means the process was collected between the two reads: ended.
// macOS has no /proc, so the signal alone decides there.
const alive = (pid, procRoot = '/proc', platform = process.platform) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (platform !== 'linux') return true;
  try { return !/^State:\s+Z/m.test(readFileSync(`${procRoot}/${pid}/status`, 'utf8')); } catch { return false; }
};

test('a process whose status file is gone counts as ended on Linux, and a signal alone decides elsewhere', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-proc-'));
  try {
    assert.equal(alive(process.pid, root, 'linux'), false);
    assert.equal(alive(process.pid, root, 'darwin'), true);
    mkdirSync(join(root, String(process.pid)));
    writeFileSync(join(root, String(process.pid), 'status'), 'Name:\tx\nState:\tZ (zombie)\n');
    assert.equal(alive(process.pid, root, 'linux'), false);
    writeFileSync(join(root, String(process.pid), 'status'), 'Name:\tx\nState:\tS (sleeping)\n');
    assert.equal(alive(process.pid, root, 'linux'), true);
    assert.equal(alive(2 ** 22 + 12345, root, 'linux'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a run that is stopped ends the processes its tests started', async () => {
  const { dir, repo, env } = sandbox({
    'kid.test.mjs': "import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\n"
      + "const k = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n"
      + `writeFileSync(${JSON.stringify(join('PIDFILE'))}, String(k.pid));\nawait new Promise(() => setInterval(() => {}, 1000));\n`,
  });
  const pidFile = join(dir, 'kid-pid');
  writeFileSync(join(repo, 'tests', 'kid.test.mjs'), readFileSync(join(repo, 'tests', 'kid.test.mjs'), 'utf8').replace('"PIDFILE"', JSON.stringify(pidFile)).replace('PIDFILE', pidFile));
  const { spawn } = await import('node:child_process');
  const run = spawn(process.execPath, [runner, 'tests/kid.test.mjs'], { cwd: repo, env, stdio: 'ignore' });
  const closed = new Promise(r => run.on('close', r));
  try {
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 50));
    const kid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(alive(kid));
    run.kill('SIGTERM');
    await closed;
    let up = true;
    for (let i = 0; i < 100 && (up = alive(kid)); i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(up, false);
  } finally { run.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
});

// The shared-process check: each planted file is run alone through the runner, so the result names only that file.
function planted(body, { name = 'p' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    writeFileSync(join(repo, 'tests', `${name}.test.mjs`), `import test, { before, after, describe } from 'node:test';\n${body}\n`);
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '1' };
    const r = spawnSync(process.execPath, [runner, `tests/${name}.test.mjs`], { cwd: repo, encoding: 'utf8', env });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a test that leaves one thing changed in the shared process fails under its own name', () => {
  const cases = {
    'an environment value': ["test('leaks env', () => { process.env.MADE_UP_LEAK = 'secret-value-1'; });", /"leaks env" in tests\/p\.test\.mjs left .*MADE_UP_LEAK was added/],
    'the working folder': ["import { chdir } from 'node:process';\ntest('leaks cwd', () => { chdir('/'); });", /"leaks cwd" in tests\/p\.test\.mjs left .*working folder changed/],
    'a replaced fetch': ["test('leaks fetch', () => { globalThis.fetch = async () => ({}); });", /"leaks fetch" in tests\/p\.test\.mjs left .*fetch was replaced/],
    'a replaced Date.now': ["test('leaks clock', () => { Date.now = () => 1; });", /"leaks clock" in tests\/p\.test\.mjs left .*Date\.now was replaced/],
    'a timer left running': ["test('leaks timer', () => { const t = setInterval(() => {}, 1e6); globalThis.__t = t; });\nafter(() => clearInterval(globalThis.__t));", /"leaks timer" in tests\/p\.test\.mjs left .*Timeout resource is still open/],
    'a server left open': ["import { createServer } from 'node:http';\ntest('leaks server', async () => { globalThis.__s = createServer(); await new Promise(r => globalThis.__s.listen(0, '127.0.0.1', r)); });\nafter(() => globalThis.__s.close());", /"leaks server" in tests\/p\.test\.mjs left .*TCPServerWrap resource is still open/],
  };
  for (const [what, [body, message]] of Object.entries(cases)) {
    const r = planted(body);
    assert.notEqual(r.status, 0, `${what}: the run passed`);
    assert.match(r.out, message, what);
    assert.doesNotMatch(r.out, /secret-value-1/, 'an environment value is named, never shown');
  }
});

test('a file that changes and restores these in its hooks and tests passes', () => {
  const r = planted(`
describe('d', () => {
  let was;
  before(() => { was = { fetch: globalThis.fetch, now: Date.now, cwd: process.cwd() }; process.env.MADE_UP_OK = '1'; globalThis.fetch = async () => ({}); Date.now = () => 5; process.chdir('/'); });
  after(() => { delete process.env.MADE_UP_OK; globalThis.fetch = was.fetch; Date.now = was.now; process.chdir(was.cwd); });
  test('uses them', () => { if (process.env.MADE_UP_OK !== '1') throw new Error('hook did not run'); });
});
test('sets and restores in itself', async (t) => {
  t.mock.method(Math, 'random', () => 1);
  process.env.MADE_UP_OK2 = '1';
  const timer = setTimeout(() => {}, 1e6); clearTimeout(timer);
  delete process.env.MADE_UP_OK2;
});`);
  assert.equal(r.status, 0, r.out);
});

test('a file that sets an environment value when it loads and never undoes it fails and is named', () => {
  const r = planted("process.env.MADE_UP_LOAD = 'x';\ntest('fine', () => {});", { name: 'loader' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /MADE_UP_LOAD was added \(by tests\/loader\.test\.mjs, when it loaded\)/);
});

test('a hook that sets a value and never undoes it fails and names the file', () => {
  const r = planted("before(() => { process.env.MADE_UP_HOOK = 'x'; });\ntest('fine', () => {});", { name: 'hooker' });
  assert.notEqual(r.status, 0, r.out);
  assert.match(r.out, /MADE_UP_HOOK was added \(by (tests\/hooker\.test\.mjs, when it loaded|a hook of tests\/hooker\.test\.mjs)\)/);
});

test('a run that was killed and left its root is cleaned by the next one', async () => {
  const { removeStaleRoots } = await import('../scripts/test.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-stale-'));
  try {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    mkdirSync(join(dir, `oft-${dead}-abc123`));
    mkdirSync(join(dir, `oft-${process.pid}-live00`));
    mkdirSync(join(dir, 'other'));
    assert.deepEqual(removeStaleRoots(dir), [`oft-${dead}-abc123`]);
    assert.equal(existsSync(join(dir, `oft-${process.pid}-live00`)), true);
    assert.equal(existsSync(join(dir, 'other')), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run that leaves an entry in the real temp folder fails when the leak check is on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-leak-'));
  try {
    mkdirSync(join(dir, 'repo', 'tests'), { recursive: true });
    mkdirSync(join(dir, 'tmp'));
    writeFileSync(join(dir, 'repo', 'tests', 'a.test.mjs'),
      `import { mkdirSync } from 'node:fs';\nmkdirSync(${JSON.stringify(join(dir, 'tmp', 'leak-one'))});\n`);
    execFileSync('git', ['init', '-q', join(dir, 'repo')]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, OF_SHARED_PROCS: '1', TMPDIR: join(dir, 'tmp'), OF_TEST_LEAK_CHECK: '1', OF_TEST_AGAIN: '1' };
    const r = spawnSync(process.execPath, [runner], { cwd: join(dir, 'repo'), encoding: 'utf8', env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /left 1 entry.*leak-one/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a system entry in the temp folder is no leak, a test folder is', async () => {
  const { leftBehind } = await import('../scripts/test.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'sysname-'));
  try {
    for (const n of ['com.apple.made-up', 'daemonfolder']) mkdirSync(join(dir, n));
    mkdirSync(join(dir, 'of-made-up-x'));
    assert.deepEqual(leftBehind([], dir), ['of-made-up-x']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a folder of another user in the temp folder is no leak', { skip: !process.getuid }, async () => {
  const { leftBehind } = await import('../scripts/test.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'otheruser-'));
  try {
    mkdirSync(join(dir, 'systemd-private-made-up'));
    assert.deepEqual(leftBehind([], dir), ['systemd-private-made-up']);
    assert.deepEqual(leftBehind([], dir, process.getuid() + 1), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the shards hold every test file once, and the stored table keeps the five Linux shards within 30 percent', async () => {
  const { shardOf, allTests, SHARD_TIMES } = await import('../scripts/test.mjs');
  const all = allTests();
  for (const count of [3, 5]) {
    const parts = Array.from({ length: count }, (_, i) => shardOf(all, `${i + 1}/${count}`));
    assert.equal(parts.flat().length, all.length, 'the same number of files run as before');
    assert.deepEqual(parts.flat().sort(), all);
  }
  const times = JSON.parse(readFileSync(SHARD_TIMES, 'utf8'));
  const sums = Array.from({ length: 5 }, (_, i) => shardOf(all, `${i + 1}/5`).reduce((n, f) => n + (times[f] > 0 ? times[f] : 1), 0));
  assert.ok(Math.max(...sums) <= Math.min(...sums) * 1.3, `shard weights ${sums}`);
});

// --- one second try of a failed file (OF_TEST_RETRY=1, the gate) ---
// A file that fails until its counter reaches `passes`; each run of the file adds one line to the counter.
const failsUntil = (counter, passes) => `import test from 'node:test';\nimport { appendFileSync, readFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(counter)}, 'x');\n`
  + `for (const n of ['made']) test(n + ' up', () => { if (readFileSync(${JSON.stringify(counter)}, 'utf8').length < ${passes}) throw new Error('first try'); });\n`;
function retried(build, env = {}) {
  const s = sandbox({}, { OF_TEST_RETRY: '1', OF_TEST_AGAIN: '1', GITHUB_ACTIONS: 'true', OF_SHARED_PROCS: '2', ...env });
  try {
    s.env.GITHUB_STEP_SUMMARY = join(s.dir, 'summary');
    const { files, lists = {} } = build(s.dir);
    for (const [n, body] of Object.entries({ ...files, ...lists })) writeFileSync(join(s.repo, 'tests', n), body);
    const r = spawnSync(process.execPath, [runner], { cwd: s.repo, encoding: 'utf8', env: s.env });
    const read = f => { try { return readFileSync(join(s.dir, f), 'utf8'); } catch { return ''; } };
    const counts = Object.fromEntries(Object.keys(files).map(f => f.split('.')[0]).map(n => [n, read(n).length]));
    return { status: r.status, out: r.stdout + r.stderr, summary: read('summary'), runs: n => counts[n] };
  } finally { rmSync(s.dir, { recursive: true, force: true }); }
}

test('a failed file runs once more; one that passes then is named as unstable and the run passes, in each kind of group', () => {
  const r = retried(dir => ({
    files: { 'a.test.mjs': failsUntil(join(dir, 'a'), 2), 'b.test.mjs': failsUntil(join(dir, 'b'), 2), 'c.test.mjs': failsUntil(join(dir, 'c'), 2), 'ok.test.mjs': failsUntil(join(dir, 'ok'), 0) },
    lists: { 'isolated.txt': 'tests/b.test.mjs\n', 'timed.txt': 'tests/c.test.mjs\n' },
  }));
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(['a', 'b', 'c', 'ok'].map(r.runs), [2, 2, 2, 1], 'only the failed files run again');
  assert.match(r.out, /^tests: second try of 3 failed files: tests\/a\.test\.mjs, tests\/b\.test\.mjs, tests\/c\.test\.mjs$/m);
  for (const n of ['a', 'b', 'c']) {
    assert.match(r.out, new RegExp(`^::warning file=tests/${n}\\.test\\.mjs,title=unstable test::`, 'm'));
    assert.match(r.summary, new RegExp(`tests/${n}\\.test\\.mjs`));
  }
});

test('a file that fails twice fails the run, and the unstable one beside it is still named', () => {
  const r = retried(dir => ({ files: { 'a.test.mjs': failsUntil(join(dir, 'a'), 99), 'b.test.mjs': failsUntil(join(dir, 'b'), 2) } }));
  assert.equal(r.status, 1);
  assert.equal(r.runs('a'), 2, 'one second try, no third');
  assert.match(r.summary, /b\.test\.mjs/);
  assert.doesNotMatch(r.summary, /a\.test\.mjs/);
});

test('no second try without the setting, for too many failed files, or for a process that stopped before its last test', () => {
  const once = retried(dir => ({ files: { 'a.test.mjs': failsUntil(join(dir, 'a'), 2) } }), { OF_TEST_RETRY: '' });
  assert.deepEqual([once.status, once.runs('a')], [1, 1]);
  const many = retried(dir => ({ files: Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`f${n}.test.mjs`, failsUntil(join(dir, `f${n}`), 2)])) }));
  assert.deepEqual([many.status, many.runs('f1')], [1, 1]);
  // b ends the process after a failed: the tests of c never ran, so a pass of a alone must not pass the run.
  const cut = retried(dir => ({ files: { 'a.test.mjs': failsUntil(join(dir, 'a'), 2), 'b.test.mjs': "import test from 'node:test';\ntest('ends all', () => { process.kill(process.pid, 'SIGKILL'); });\n", 'c.test.mjs': failsUntil(join(dir, 'c'), 0) } }), { OF_SHARED_PROCS: '1' });
  assert.notEqual(cut.status, 0, cut.out);
  assert.equal(cut.runs('a'), 1);
});

test('a shared process left changed fails the run although its failed file would pass on a second try', () => {
  const r = retried(dir => ({ files: { 'a.test.mjs': failsUntil(join(dir, 'a'), 2), 'b.test.mjs': "import test from 'node:test';\nprocess.env.MADE_UP_LOAD2 = 'x';\ntest('fine', () => {});\n" } }), { OF_SHARED_PROCS: '1' });
  assert.notEqual(r.status, 0, r.out);
  assert.equal(r.runs('a'), 1);
});

test('a group is run again only when each of its files is known to have ended', async () => {
  const { toRetry } = await import('../scripts/test.mjs');
  const at = f => join(process.cwd(), f), files = ['tests/a.test.mjs', 'tests/b.test.mjs'], fail = `fail ${at(files[0])}`;
  assert.deepEqual(toRetry([{ files, lines: [fail, 'end'] }]), [files[0]], 'the shared process went to its end');
  assert.deepEqual(toRetry([{ files, lines: [fail, `done ${at(files[1])}`] }]), [files[0]], 'the other file ended in its own process');
  assert.equal(toRetry([{ files, lines: [fail] }]), null, 'the other file may never have run');
  assert.equal(toRetry([{ files, lines: ['end'] }]), null, 'a failure with no test');
  assert.equal(toRetry([{ files, lines: [] }]), null, 'a crash');
  assert.equal(toRetry([{ files, lines: [`fail ${at('scripts/test-guard.mjs')}`, fail, 'end'] }]), null, 'a failure outside the test files');
  assert.equal(toRetry([{ files, lines: [fail, 'end'] }, { files: ['tests/c.test.mjs'], lines: [] }]), null, 'one group that cannot be judged stops all');
});

test('the gate asks for the second try, the search for a breaking commit does not', () => {
  const of = f => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  assert.equal(of('.github/workflows/gate.yml').match(/OF_TEST_RETRY: 1/g).length, 2);
  assert.doesNotMatch(of('scripts/culprit.mjs') + of('.github/workflows/culprit.yml'), /OF_TEST_RETRY/);
});
