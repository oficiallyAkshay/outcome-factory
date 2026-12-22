// Temporary CI probe: which test files fail or hang when all files share one Node process.
import { spawn } from 'node:child_process';
import { readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const reporter = fileURLToPath(new URL('./probe-reporter.mjs', import.meta.url));
const all = readdirSync('tests').filter(f => f.endsWith('.test.mjs')).map(f => `tests/${f}`).sort();
const out = process.env.GITHUB_STEP_SUMMARY || '/dev/null';
const log = s => { console.log(s); appendFileSync(out, s + '\n'); };

function rng(seed) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); }
function shuffle(a, seed) { const r = rng(seed); a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

function run(files, ms) {
  return new Promise(done => {
    const t0 = Date.now();
    const c = spawn(process.execPath, ['--no-warnings', '--test', '--experimental-test-isolation=none', '--test-force-exit', `--test-reporter=${reporter}`, ...files], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    c.stdout.on('data', d => { text += d; });
    const timer = setTimeout(() => { c.kill('SIGKILL'); }, ms);
    c.on('close', (code, sig) => { clearTimeout(timer); done({ code, sig, text, secs: (Date.now() - t0) / 1000 }); });
  });
}

const excluded = new Map((process.env.PROBE_EXCLUDE || '').split(',').filter(Boolean).map(f => [f, 'given']));
let clean = 0;
for (let round = 1; round <= 40 && clean < 5; round++) {
  const files = shuffle(all.filter(f => !excluded.has(f)), round * 7919);
  const r = await run(files, 420000);
  const fails = new Map(); const started = new Map(); const finished = new Set();
  for (const line of r.text.split('\n')) {
    const m = /^(FAIL|START|DONE) (\S+) (.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'FAIL' && !fails.has(m[2])) fails.set(m[2], m[3].slice(0, 200));
    if (m[1] === 'START') started.set(m[2] + ' ' + m[3], m[2]);
    if (m[1] === 'DONE') finished.add(m[2] + ' ' + m[3]);
  }
  const hung = r.sig ? [...new Set([...started].filter(([k]) => !finished.has(k)).map(([, f]) => f))] : [];
  log(`round ${round}: ${files.length} files, code ${r.code} sig ${r.sig} ${r.secs}s, failing files ${fails.size}, hung ${hung.join(' ')}`);
  for (const [f, why] of fails) { excluded.set(f, `fails shared: ${why}`); log(`  FAIL ${f}: ${why}`); }
  for (const f of hung) { excluded.set(f, 'hangs shared'); log(`  HANG ${f}`); }
  if (r.sig && !hung.length) log('  hang with no open test: ' + r.text.split('\n').slice(-5).join(' | '));
  if (r.code === 0 && !fails.size) clean++; else clean = 0;
  if (r.code !== 0 && !fails.size && !hung.length) log('  nonzero exit with no failing file; tail: ' + r.text.split('\n').slice(-8).join(' | '));
}
log(`\nEXCLUDED ${excluded.size}:`);
for (const [f, why] of [...excluded].sort()) log(`- ${f} — ${why}`);
writeFileSync('probe-excluded.txt', [...excluded.keys()].sort().join('\n') + '\n');
log(`clean rounds at end: ${clean}`);
