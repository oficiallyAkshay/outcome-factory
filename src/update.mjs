// Updates: find a newer release on GitHub, install it with npm, and restart the engine without stopping work.
// The restart hands running jobs over (controller.handoff): they keep running, and the new engine leaves them
// alone while they hold their claim. Nothing waits for work to finish, and no finished step runs again.
import { spawnSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, renameSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const NPM_TIMEOUT = 5 * 60_000; // a hung npm must not freeze the serving process (spawnSync blocks the loop)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
export const VERSION = pkg.version;
// Where releases come from: OF_RELEASE_REPO, else release.json, which the release workflow writes into the package
// (owner/name of the repository it ran in). A copy from git has neither and does not look for updates.
const stamped = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'release.json'), 'utf8')).repo ?? null; } catch { return null; } })();
const REPO = process.env.OF_RELEASE_REPO || stamped;

// -1, 0 or 1. Plain x.y.z; a pre-release sorts before its release.
export function compare(a, b) {
  const p = v => String(v).replace(/^v/, '').split('-');
  const [ma, pa] = p(a), [mb, pb] = p(b);
  const xa = ma.split('.').map(Number), xb = mb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((xa[i] ?? 0) !== (xb[i] ?? 0)) return (xa[i] ?? 0) < (xb[i] ?? 0) ? -1 : 1;
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  return pa < pb ? -1 : 1;
}

// The latest release: { version, tarball, digest? } (digest: the SHA-256 GitHub states for the asset), or null when there
// is none or it has no npm package.
export async function latest({ repo = REPO, fetchImpl = fetch } = {}) {
  if (!repo) return null;
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the release answer was ${res.status}`);
  const rel = await res.json();
  const asset = (rel.assets ?? []).find(a => /^outcome-factory-.*\.tgz$/.test(a.name));
  return asset ? { version: String(rel.tag_name).replace(/^v/, ''), tarball: asset.browser_download_url, ...(/^sha256:[0-9a-f]{64}$/.test(asset.digest) && { digest: asset.digest.slice(7) }) } : null;
}

// Whether this engine runs from npm's global folder, so npm can replace it. A git checkout updates with git.
function globalInstall({ root = ROOT, exec = spawnSync } = {}) {
  const r = exec('npm', ['root', '-g'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
  if (r.status !== 0) return false;
  try { return realpathSync(root).startsWith(realpathSync(r.stdout.trim()) + sep); } catch { return false; }
}

// Whether the code in `dir` runs: it makes a scratch config with its own `init`, serves it on a spare port with a
// scratch home (so it meets no claim, database or log of the running engine), and must answer /api/version with
// `version`. Resolves to null when healthy, else the reason.
async function probe(dir, version, { timeout = 30_000 } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'of-probe-')), bin = join(dir, 'bin', 'of.mjs');
  // A crash's last line is node's version, so the reason is the first line that names an error.
  const why = t => { const ls = String(t ?? '').trim().split('\n'); return ls.find(l => /Error\b/.test(l)) ?? ls.pop(); };
  const env = { ...process.env, HOME: tmp, OF_HOME: join(tmp, 'home') };
  for (const k of ['OF_PORT', 'OF_SUPERVISED', 'OF_REPLACES_PID', 'OF_ENGINE_HOME', 'LINEAR_API_KEY']) delete env[k];
  const config = join(tmp, 'cfg', 'outcome-factory.json');
  try {
    const init = spawnSync(process.execPath, [bin, 'init', dirname(config)], { env, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    if (init.status !== 0) return `init exited ${init.status ?? init.error?.message}: ${why(init.stderr)}`;
    const child = spawn(process.execPath, [bin, 'serve', '--port', '0', '--config', config], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = '';
      const url = await new Promise(ok => {
        const t = setTimeout(() => ok(null), timeout);
        const read = d => { out += d; const m = out.match(/api on (http:\/\/127\.0\.0\.1:\d+)/); if (m) { clearTimeout(t); ok(m[1]); } };
        child.stdout.on('data', read); child.stderr.on('data', d => { out += d; });
        child.once('exit', () => { clearTimeout(t); ok(null); });
      });
      if (!url) return `serve did not answer: ${why(out)}`;
      const got = await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(5000) }).then(r => r.json()).catch(e => ({ error: e.message }));
      return got.version === version ? null : `/api/version answered ${JSON.stringify(got)}`;
    } finally { child.kill('SIGKILL'); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// An app-managed engine (the Mac app sets OF_ENGINE_HOME): each version unpacks into <home>/<version>, and the
// <home>/current link points at the one to run. The engine has no dependencies, so unpacking is the whole install.
// The new version must pass `check` (the probe) before the link moves; when it does not, it is removed and the link
// stays on the old version.
async function installManaged(home, { version, tarball, digest, fetchImpl = fetch, exec = spawnSync, check = probe } = {}) {
  const dir = join(home, version), tmp = join(home, `.${version}.part`), file = join(tmpdir(), `outcome-factory-${version}-${process.pid}.tgz`);
  if (!existsSync(join(dir, 'package.json'))) {
    const res = await fetchImpl(tarball, { headers: { 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`download ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (digest && createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('the download does not match the SHA-256 the release states');
    writeFileSync(file, bytes);
    rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
    const r = exec('tar', ['-xzf', file, '-C', tmp, '--strip-components', '1'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    rmSync(file, { force: true });
    if (r.status !== 0) throw new Error(`unpack: ${String(r.stderr ?? '').trim()}`);
    if (JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8')).version !== version) throw new Error('the package is not the version it claims');
    rmSync(dir, { recursive: true, force: true }); renameSync(tmp, dir);
  }
  const bad = await check(dir, version);
  if (bad) { rmSync(dir, { recursive: true, force: true }); throw Object.assign(new Error(bad), { check: true }); }
  const link = join(home, 'current'), next = join(home, '.current.next');
  rmSync(next, { force: true }); symlinkSync(version, next); renameSync(next, link);
  return dir;
}

// Check, and install when newer. Returns { state: 'current' | 'available' | 'installed' | 'failed', version?, error? }.
// Either way the new code passes `check` before it replaces the running copy: a failed check changes nothing.
export async function update({ current = VERSION, install = true, managed = process.env.OF_ENGINE_HOME || null, exec = spawnSync, fetchImpl = fetch, repo = REPO, isGlobal = () => globalInstall({ exec }), check = probe } = {}) {
  let rel;
  try { rel = await latest({ repo, fetchImpl }); } catch (e) { return { state: 'failed', error: `check: ${e.message ?? e}` }; }
  if (!rel || compare(rel.version, current) <= 0) return { state: 'current', version: current };
  if (install && managed) {
    try { await installManaged(managed, { ...rel, fetchImpl, exec, check }); return { state: 'installed', version: rel.version }; }
    catch (e) { return { state: 'failed', version: rel.version, error: `${e.check ? 'check' : 'install'}: ${e.message ?? e}` }; }
  }
  if (!install || !isGlobal()) return { state: 'available', version: rel.version };
  const npm = args => { const r = exec('npm', ['install', ...args, '--no-fund', '--no-audit', rel.tarball], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    return r.status === 0 ? null : r.error?.message ?? String(r.stderr ?? '').trim().split('\n').slice(-3).join(' '); };
  const stage = mkdtempSync(join(tmpdir(), 'of-stage-'));
  try {
    const bad = npm(['--prefix', stage]) ?? await check(join(stage, 'node_modules', 'outcome-factory'), rel.version).then(e => e && `check: ${e}`);
    if (bad) return { state: 'failed', version: rel.version, error: bad };
  } finally { rmSync(stage, { recursive: true, force: true }); }
  const err = npm(['--global']);
  return err ? { state: 'failed', version: rel.version, error: err } : { state: 'installed', version: rel.version };
}
