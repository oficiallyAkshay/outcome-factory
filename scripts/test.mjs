// The local test run, made light for a machine that runs many sessions at once. CI calls node --test itself. Here: at
// most 4 test files at once, below normal priority, one temp folder deleted at the end, compiled code kept between runs,
// and no repeat of a run that passed on the same code.
// Run: npm test [-- tests/a.test.mjs ...]. OF_TEST_AGAIN=1 repeats a run that already passed.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, constants, homedir, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_PROCESSES = 4;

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

export async function runTests(files) {
  const cache = join(homedir(), '.cache', 'outcome-factory');
  const key = passKey(files);
  const passed = key && join(cache, 'passed', key);
  if (passed && !process.env.OF_TEST_AGAIN && existsSync(passed)) {
    console.log('tests: these files already passed on this exact code (OF_TEST_AGAIN=1 runs them again)');
    return 0;
  }
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here: run at normal priority */ }
  const temp = mkdtempSync(join(tmpdir(), 'oft-'));
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || join(cache, 'compiled') };
  delete env.NODE_TEST_CONTEXT; // the run reports to itself, also when a test starts it
  let child;
  const stop = signal => {
    child?.kill(signal);
    rmSync(temp, { recursive: true, force: true });
    process.exit(1);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, stop);
  const node = args => new Promise(done => {
    child = spawn(process.execPath, ['--no-warnings', ...args], { stdio: 'inherit', env });
    child.on('close', code => done(code ?? 1));
  });
  try {
    const slots = Math.max(1, Math.min(MAX_PROCESSES, availableParallelism() - 1));
    const code = await node(['--test', `--test-concurrency=${slots}`, ...files]);
    if (!code && passed) { mkdirSync(join(cache, 'passed'), { recursive: true }); writeFileSync(passed, ''); }
    return code;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export const allTests = () => readdirSync('tests').filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`).sort();

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const named = process.argv.slice(2);
  process.exit(await runTests(named.length ? named : allTests()));
}
