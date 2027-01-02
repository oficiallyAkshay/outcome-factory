// The test run, made light for a machine that runs many sessions at once; CI runs it too, one shard a leg. Test files run
// in one shared Node process (scripts/test-shared.mjs, which fails a test or a file that leaves it changed), which saves a process start and a module load for each file; the files in tests/isolated.txt
// change state the process shares or hang when shared, so they run in their own processes, at most 4 at once. Also: below
// normal priority, the files in tests/timed.txt last and one at a time, one temp folder deleted at the end, compiled code
// kept between runs, and no repeat of a run that passed on the same code.
// Run: npm test [-- tests/a.test.mjs ...] [-- --shard=1/3]. OF_TEST_AGAIN=1 repeats a run that already passed.
// OF_TEST_RETRY=1 (the gate sets it) runs each failed file once more at the end, alone: a file that passes then does not fail the run, and is
// named as unstable. The search for a breaking commit (scripts/culprit.mjs) does not set it, so a failure stays a failure there.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, constants, homedir, setPriority, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { END } from './test-failed.mjs';
import { SECOND_TRY, UNSTABLE } from '../src/second-try.mjs';

export const MAX_PROCESSES = 4;
const SHARED_ENTRY = fileURLToPath(new URL('./test-shared.mjs', import.meta.url));
const FAILED_REPORTER = new URL('./test-failed.mjs', import.meta.url).href;
// More failed files than this is a break, not chance: they are not run again.
export const RETRY_MAX = 5;
// The files to run again of a run's failed groups, each { files, lines } with what its reporter wrote (scripts/test-failed.mjs); null when they
// are not run again: a file may have been cut off before its end (a crash), the shared process was left changed, the failed test is in no
// file of the group, or too many files failed.
export function toRetry(groups, max = RETRY_MAX) {
  const out = new Set();
  for (const { files, lines } of groups) {
    const of = word => lines.filter(l => l.startsWith(`${word} `)).map(l => relative(process.cwd(), l.slice(5)));
    const failed = of('fail'), ended = new Set([...failed, ...of('done')]);
    if (!failed.length || failed.some(f => !files.includes(f)) || !(lines.includes(END) || files.every(f => ended.has(f)))) return null;
    for (const f of failed) out.add(f);
  }
  return out.size <= max ? [...out].sort() : null;
}
// The longest one test may run, in milliseconds; a test that passes it fails, so a hung test never holds a run. OF_TEST_TIMEOUT sets another.
export const TEST_TIMEOUT_MS = 120_000;
export const timeoutMs = (env = process.env) => (Number(env.OF_TEST_TIMEOUT) > 0 ? Number(env.OF_TEST_TIMEOUT) : TEST_TIMEOUT_MS);

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// One key for the Node version, the files to run and every byte git sees in the checkout; null outside a checkout.
export function passKey(files) {
  try {
    const h = createHash('sha256').update(`${process.version}\n${files.join('\n')}\n`);
    h.update(git('ls-files', '-s')).update(git('diff'));
    for (const f of git('ls-files', '-z', '--others', '--exclude-standard').split('\0').filter(Boolean)) h.update(f).update(readFileSync(f));
    return h.digest('hex');
  } catch { return null; }
}

export const ISOLATED = 'tests/isolated.txt';
// Files whose tests measure time or idle share on the machine: they run after every other file, one at a time, each in its
// own process, so no other test's load counts against their limits. Same format as the isolated list.
export const TIMED = 'tests/timed.txt';
// The files of that list that only measure the engine's speed, which is one code on every system. With OF_SKIP_SPEED=1 a run of the whole
// suite leaves them out: the gate sets it for a pull request's macOS shards, where they took about 45 seconds of 4 minutes. Linux runs them on
// every pull request, and a file named by hand always runs.
export const SPEED = ['tests/serve-idle-clients.test.mjs', 'tests/serve-idle-live.test.mjs', 'tests/tick-live-board-budget.test.mjs', 'tests/load-live-board.test.mjs', 'tests/layout-saves-live-load.test.mjs', 'tests/all-saves-live-load.test.mjs'];
export const withoutSpeed = (files, env = process.env) => (env.OF_SKIP_SPEED === '1' ? files.filter(f => !SPEED.includes(f)) : files);

// The files of an isolated list: one path a line, with an optional "# why" after it.
export function parseIsolated(text) {
  return new Set(text.split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean));
}

// Each file's weight, from the stored table tests/shard-times.json (about seconds a file takes; a file not in it weighs 1).
export const SHARD_TIMES = 'tests/shard-times.json';
const readTimes = () => { try { return JSON.parse(readFileSync(SHARD_TIMES, 'utf8')); } catch { return {}; } };

// The files of shard "part/count": the sorted list dealt heaviest first to the lightest shard, so the shards take about as long. The deal
// depends only on the file names and the table, so a file keeps its shard until the table moves it.
export function shardOf(files, spec, times = readTimes()) {
  if (!spec) return files;
  const [part, count] = spec.split('/').map(Number);
  if (!(count >= 1 && part >= 1 && part <= count)) throw new Error(`bad shard ${spec}: use part/count, such as 1/3`);
  const w = f => (times[f] > 0 ? times[f] : 1);
  const load = Array(count).fill(0), mine = [];
  for (const f of [...files].sort().sort((a, b) => w(b) - w(a))) {
    const i = load.indexOf(Math.min(...load));
    load[i] += w(f);
    if (i === part - 1) mine.push(f);
  }
  return mine.sort();
}

// The files that share one process, and the files that run alone.
export function splitTests(files, isolated) {
  return { shared: files.filter(f => !isolated.has(f)), alone: files.filter(f => isolated.has(f)) };
}

// How many processes run the shared files at once: OF_SHARED_PROCS, else one (a machine that runs many sessions at once stays light).
// The gate sets it for its macOS legs.
export const CHUNKS_PER_PROCESS = 4;
export const sharedProcs = (env = process.env) => (Number(env.OF_SHARED_PROCS) >= 1 ? Math.min(16, Math.floor(Number(env.OF_SHARED_PROCS))) : 1);
// The files in `count` chunks, dealt one by one so a run of slow neighbours (files of one name) does not land in one chunk.
export function chunksOf(files, count) {
  const n = Math.max(1, Math.min(count, files.length));
  const out = Array.from({ length: n }, () => []);
  files.forEach((f, i) => out[i % n].push(f));
  return out;
}

export const ROOT_PREFIX = 'oft-';
const ROOT_RE = /^oft-(\d+)-/;

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

const entriesOf = dir => { try { return readdirSync(dir); } catch { return []; } };

// Deletes the roots that killed runs left: a root is named oft-<pid>-..., and one whose process is gone is stale.
export function removeStaleRoots(dir = tmpdir()) {
  const gone = [];
  for (const name of entriesOf(dir)) {
    const m = ROOT_RE.exec(name);
    if (!m || alive(Number(m[1]))) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
    gone.push(name);
  }
  return gone;
}

// A name the system makes in its own temp folder (macOS daemons write com.apple.* and plain names beside ours): a test's folder always has a dash in its name.
const systemName = n => n.startsWith('com.apple.') || !n.includes('-');
// An entry of another user is never a test's: on Linux a system service that starts during the run adds systemd-private-<id>-..., which belongs to root.
const otherUser = (path, uid) => { try { return uid !== undefined && lstatSync(path).uid !== uid; } catch { return true; } }; // gone since the listing: nothing is left

// The entries a run added to the temp folder and left, never counting a root of a live run or a system entry.
export function leftBehind(before, dir = tmpdir(), uid = process.getuid?.()) {
  const known = new Set(before);
  return entriesOf(dir).filter(n => !known.has(n) && !systemName(n) && !(ROOT_RE.test(n) && alive(Number(ROOT_RE.exec(n)[1]))) && !otherUser(join(dir, n), uid));
}

const readList = file => { try { return parseIsolated(readFileSync(file, 'utf8')); } catch { return new Set(); } };

export async function runTests(files) {
  const cache = join(homedir(), '.cache', 'outcome-factory');
  const key = passKey(files);
  const passed = key && join(cache, 'passed', key);
  if (passed && !process.env.OF_TEST_AGAIN && existsSync(passed)) {
    console.log('tests: these files already passed on this exact code (OF_TEST_AGAIN=1 runs them again)');
    return 0;
  }
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here: run at normal priority */ }
  removeStaleRoots();
  const before = entriesOf(tmpdir());
  const temp = mkdtempSync(join(tmpdir(), `${ROOT_PREFIX}${process.pid}-`));
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp,
     NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(cache, 'compiled'),
     TZ: 'UTC' }; // one zone for every test: a text a person reads holds the machine's own time (src/time.mjs)
  delete env.OF_TEST_RETRY; // this run's setting, not one of a runner that a test starts
  delete env.NODE_TEST_CONTEXT; // the run reports to itself, also when a test starts it
  const children = new Set();
  const retry = Boolean(process.env.OF_TEST_RETRY), bad = []; // bad: the groups that failed, for toRetry
  let started = 0;
  // Each node process leads its own process group, so one signal also ends every process a test left running (a fixture, a browser).
  const endOne = (c, signal) => {
    if (!c?.pid) return;
    try { process.kill(process.platform === 'win32' ? c.pid : -c.pid, signal); } catch { /* already gone */ }
  };
  const end = signal => { for (const c of children) endOne(c, signal); };
  const stop = signal => {
    end(signal);
    rmSync(temp, { recursive: true, force: true });
    process.exit(1);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, stop);
  // quiet: the process's output is held and written whole when it ends, so processes that run at once do not interleave their lines.
  // Each process has its own root for run folders (run-tmp.mjs would otherwise use /tmp/of-<uid>): an engine a test starts sweeps the
  // folders of runs it does not know, and with one root for all it took the open run of a test in the process beside it.
  // files: the test files of this process, given on a first try only, so that a failed one can be named and run again.
  const node = (args, more = {}, quiet = false, files = null) => new Promise(done => {
    const n = started + 1, list = retry && files ? join(temp, `failed-${n}`) : null;
    // A second reporter needs the first one named: the one Node picks by itself when the output is no terminal.
    const report = list ? [`--test-reporter=${Number(process.versions.node.split('.')[0]) >= 23 ? 'spec' : 'tap'}`, '--test-reporter-destination=stdout', `--test-reporter=${FAILED_REPORTER}`, '--test-reporter-destination=stdout'] : [];
    const c = spawn(process.execPath, ['--no-warnings', `--test-timeout=${timeoutMs()}`, '--test-force-exit', ...report, ...args], { stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...env, OF_RUN_TMP_ROOT: join(temp, `r${++started}`), ...more, ...(list && { OF_TEST_FAILED_LIST: list }) }, detached: process.platform !== 'win32' });
    children.add(c);
    const out = [];
    if (quiet) for (const s of [c.stdout, c.stderr]) s.on('data', d => out.push(d));
    c.on('close', code => { endOne(c, 'SIGKILL'); children.delete(c); if (quiet) process.stdout.write(Buffer.concat(out));
      if (list && code !== 0) bad.push({ files, lines: existsSync(list) ? readFileSync(list, 'utf8').split('\n').filter(Boolean) : [] });
      done(code ?? 1); });
  });
  // The shared files in several processes at once. The files wait far more than they compute (a poll, a timer, a child), so one process
  // used one core of a runner while the others sat idle: on macOS the whole suite took 17 minutes in one process. The files go in chunks
  // that a few processes take in turn; a process loads its chunk's files one after another, as the one process did.
  // Each process has its own temp folder, with its own root for run folders: some names in it are fixed (a run's folder is named by its run id,
  // the stop self-test's by nothing), so with one folder a test removed the files of a test in the process beside it (2026-12-27).
  const sharedRun = async (list, procs) => {
    if (procs <= 1 || list.length < 2) return node(['--test', '--experimental-test-isolation=none', SHARED_ENTRY], { OF_TEST_FILES: JSON.stringify(list) }, false, list);
    const chunks = chunksOf(list, procs * CHUNKS_PER_PROCESS);
    let next = 0, code = 0;
    await Promise.all(Array.from({ length: Math.min(procs, chunks.length) }, async () => {
      while (next < chunks.length) {
        const own = join(temp, String(next)), mine = chunks[next++]; // a short name: a socket path holds at most 104 characters on macOS
        mkdirSync(own);
        code = (await node(['--test', '--experimental-test-isolation=none', SHARED_ENTRY], { OF_TEST_FILES: JSON.stringify(mine), TMPDIR: own, TMP: own, TEMP: own, OF_RUN_TMP_ROOT: join(own, 'runs') }, true, mine)) || code;
      }
    }));
    return code;
  };
  try {
    const slots = Math.max(1, Math.min(MAX_PROCESSES, availableParallelism() - 1));
    const timedSet = readList(TIMED), timed = files.filter(f => timedSet.has(f));
    const { shared, alone } = splitTests(files.filter(f => !timedSet.has(f)), readList(ISOLATED));
    // One entry loads the shared files in turn and checks that no test and no file leaves the process changed (scripts/test-guard.mjs).
    let code = shared.length ? await sharedRun(shared, sharedProcs()) : 0;
    if (alone.length) code = (await node(['--test', `--test-concurrency=${slots}`, ...alone], {}, false, alone)) || code;
    if (timed.length) code = (await node(['--test', '--test-concurrency=1', ...timed], {}, false, timed)) || code;
    const again = code ? toRetry(bad) : null;
    if (again?.length) {
      console.log(`${SECOND_TRY} of ${again.length} failed file${again.length > 1 ? 's' : ''}: ${again.join(', ')}`);
      const unstable = [];
      for (const f of again) { // one at a time, each in a process of its own, with the shared-process check where the file had it
        const r = shared.includes(f) ? await node(['--test', '--experimental-test-isolation=none', SHARED_ENTRY], { OF_TEST_FILES: JSON.stringify([f]) }) : await node(['--test', f]);
        if (r === 0) unstable.push(f);
      }
      for (const f of unstable) console.log(process.env.GITHUB_ACTIONS ? `::warning file=${f},title=${UNSTABLE}::${f} failed, then passed on a second try` : `tests: ${UNSTABLE}: ${f}`);
      if (unstable.length && process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Unstable tests\n\nFailed, then passed on a second try:\n\n${unstable.map(f => `- \`${f}\``).join('\n')}\n`);
      if (unstable.length === again.length) code = 0;
    }
    rmSync(temp, { recursive: true, force: true });
    // In CI (or with OF_TEST_LEAK_CHECK=1) an entry the run added to the real temp folder fails it: a test that ignores the run's temp root.
    if (process.env.CI || process.env.OF_TEST_LEAK_CHECK) {
      const left = leftBehind(before);
      if (left.length) {
        console.error(`tests: the run left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in the temp folder: ${left.slice(0, 20).join(', ')}`);
        for (const n of left) rmSync(join(tmpdir(), n), { recursive: true, force: true });
        code = code || 1;
      }
    }
    if (!code && passed) { mkdirSync(join(cache, 'passed'), { recursive: true }); writeFileSync(passed, ''); }
    return code;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export const allTests = () => readdirSync('tests').filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`).sort();

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const shard = args.find(a => a.startsWith('--shard='))?.slice(8);
  const named = args.filter(a => !a.startsWith('--'));
  process.exit(await runTests(named.length ? shardOf(named, shard) : withoutSpeed(shardOf(allTests(), shard))));
}
