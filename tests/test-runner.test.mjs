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

test('each kind of file is dealt on its own over the shards, and every file lands in one', async () => {
  const { shardByKind } = await import('../scripts/test.mjs');
  const files = ['a', 'b', 'c', 'd', 'e', 'f'], isolated = new Set(['a', 'c']), timed = new Set(['e', 'f']);
  const parts = [1, 2].map(p => shardByKind(files, `${p}/2`, isolated, timed));
  assert.deepEqual(parts, [['a', 'b', 'e'], ['c', 'd', 'f']]);
  assert.deepEqual(shardByKind(files, undefined, isolated, timed), files);
});

test('with several processes a file on the isolated list still has a process of its own, and its failure fails the run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-runner-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'tests'), { recursive: true });
    const pidOf = n => `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(join(dir, 'pids'))}, '${n} ' + process.pid + '\\n');\n`;
    for (const n of ['a', 'b', 'c']) writeFileSync(join(repo, 'tests', `${n}.test.mjs`), pidOf(n));
    writeFileSync(join(repo, 'tests', 'c.test.mjs'), pidOf('c') + "import test from 'node:test';\ntest('fails', () => { throw new Error('made-up'); });\n");
    writeFileSync(join(repo, 'tests', 'isolated.txt'), 'tests/c.test.mjs # made-up reason\n');
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, OF_SHARED_PROCS: '2' };
    const r = spawnSync(process.execPath, [runner, 'tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'], { cwd: repo, encoding: 'utf8', env });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    const pid = Object.fromEntries(readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(l => l.split(' ')));
    assert.ok(pid.c !== pid.a && pid.c !== pid.b);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
