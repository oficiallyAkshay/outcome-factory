// The test run, made light for a machine that runs many sessions at once; CI runs it too, one shard a leg. Test files run
// in one shared Node process (scripts/test-shared.mjs, which fails a test or a file that leaves it changed), which saves a process start and a module load for each file; the files in tests/isolated.txt
// change state the process shares or hang when shared, so they run in their own processes, at most 4 at once. Also: below
// normal priority, the files in tests/timed.txt last and one at a time, one temp folder deleted at the end, compiled code
// kept between runs, and no repeat of a run that passed on the same code.
// Run: npm test [-- tests/a.test.mjs ...] [-- --shard=1/3]. OF_TEST_AGAIN=1 repeats a run that already passed.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, constants, homedir, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_PROCESSES = 4;
const SHARED_ENTRY = fileURLToPath(new URL('./test-shared.mjs', import.meta.url));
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

// The files of an isolated list: one path a line, with an optional "# why" after it.
export function parseIsolated(text) {
  return new Set(text.split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean));
}

// The files of shard "part/count": every count-th file of the sorted list, so a file keeps its shard when it changes group.
export function shardOf(files, spec) {
  if (!spec) return files;
  const [part, count] = spec.split('/').map(Number);
  if (!(count >= 1 && part >= 1 && part <= count)) throw new Error(`bad shard ${spec}: use part/count, such as 1/3`);
  return [...files].sort().filter((_, i) => i % count === part - 1);
}

// The shard of a run, each kind of file dealt on its own: the timed files run one at a time at the end and the isolated ones each
// take a process, so a shard that got four of one kind ended after the others.
export function shardByKind(files, spec, isolated, timed) {
  if (!spec) return files;
  const kinds = [f => timed.has(f), f => !timed.has(f) && isolated.has(f), f => !timed.has(f) && !isolated.has(f)];
  return kinds.flatMap(is => shardOf(files.filter(is), spec)).sort();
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
     NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(cache, 'compiled') };
  delete env.NODE_TEST_CONTEXT; // the run reports to itself, also when a test starts it
  const children = new Set();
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
  const node = (args, more = {}, quiet = false) => new Promise(done => {
    const c = spawn(process.execPath, ['--no-warnings', `--test-timeout=${timeoutMs()}`, '--test-force-exit', ...args], { stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: { ...env, OF_RUN_TMP_ROOT: join(temp, `r${++started}`), ...more }, detached: process.platform !== 'win32' });
    children.add(c);
    const out = [];
    if (quiet) for (const s of [c.stdout, c.stderr]) s.on('data', d => out.push(d));
    c.on('close', code => { endOne(c, 'SIGKILL'); children.delete(c); if (quiet) process.stdout.write(Buffer.concat(out)); done(code ?? 1); });
  });
  // The shared files in several processes at once. The files wait far more than they compute (a poll, a timer, a child), so one process
  // used one core of a runner while the others sat idle: on macOS the whole suite took 17 minutes in one process. The files go in chunks
  // that a few processes take in turn; a process loads its chunk's files one after another, as the one process did.
  // Each process has its own temp folder, with its own root for run folders: some names in it are fixed (a run's folder is named by its run id,
  // the stop self-test's by nothing), so with one folder a test removed the files of a test in the process beside it (2026-12-27).
  // The files that run alone go to the same workers, first: run as a second phase they added their own time to the end of every run.
  const pool = async (list, alone, procs) => {
    const chunk = files => ({ args: ['--test', '--experimental-test-isolation=none', SHARED_ENTRY], env: { OF_TEST_FILES: JSON.stringify(files) } });
    const jobs = [...alone.map(f => ({ args: ['--test', f], env: {} })), ...(list.length ? chunksOf(list, procs * CHUNKS_PER_PROCESS).map(chunk) : [])];
    let next = 0, code = 0;
    await Promise.all(Array.from({ length: Math.min(procs, jobs.length) }, async () => {
      while (next < jobs.length) {
        const own = join(temp, String(next)), { args, env } = jobs[next++]; // a short name: a socket path holds at most 104 characters on macOS
        mkdirSync(own);
        const ended = await node(args, { ...env, TMPDIR: own, TMP: own, TEMP: own, OF_RUN_TMP_ROOT: join(own, 'runs') }, true);
        code = ended || code;
      }
    }));
    return code;
  };
  try {
    const slots = Math.max(1, Math.min(MAX_PROCESSES, availableParallelism() - 1));
    const timedSet = readList(TIMED), timed = files.filter(f => timedSet.has(f));
    const { shared, alone } = splitTests(files.filter(f => !timedSet.has(f)), readList(ISOLATED));
    // One entry loads the shared files in turn and checks that no test and no file leaves the process changed (scripts/test-guard.mjs).
    const procs = sharedProcs();
    let code = 0;
    if (procs > 1) code = await pool(shared, alone, procs);
    else {
      if (shared.length) code = await node(['--test', '--experimental-test-isolation=none', SHARED_ENTRY], { OF_TEST_FILES: JSON.stringify(shared) });
      if (alone.length) code = (await node(['--test', `--test-concurrency=${slots}`, ...alone])) || code;
    }
    if (timed.length) code = (await node(['--test', '--test-concurrency=1', ...timed])) || code;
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
  process.exit(await runTests(shardByKind(named.length ? named : allTests(), shard, readList(ISOLATED), readList(TIMED))));
}
