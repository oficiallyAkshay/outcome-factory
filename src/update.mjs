// Updates: find a newer release on GitHub, install it with npm, and restart the engine without stopping work.
// The restart hands running jobs over (controller.handoff): they keep running, and the new engine leaves them
// alone while they hold their claim. Nothing waits for work to finish, and no finished step runs again.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, mkdirSync, rmSync, renameSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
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
export const REPO = process.env.OF_RELEASE_REPO || stamped;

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

// The latest release: { version, tarball } or null when there is none or it has no npm package.
export async function latest({ repo = REPO, fetchImpl = fetch } = {}) {
  if (!repo) return null;
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'outcome-factory' } });
  if (!res.ok) return null;
  const rel = await res.json();
  const asset = (rel.assets ?? []).find(a => /^outcome-factory-.*\.tgz$/.test(a.name));
  return asset ? { version: String(rel.tag_name).replace(/^v/, ''), tarball: asset.browser_download_url } : null;
}

// Whether this engine runs from npm's global folder, so npm can replace it. A git checkout updates with git.
export function globalInstall({ root = ROOT, exec = spawnSync } = {}) {
  const r = exec('npm', ['root', '-g'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
  if (r.status !== 0) return false;
  try { return realpathSync(root).startsWith(realpathSync(r.stdout.trim()) + sep); } catch { return false; }
}

// An app-managed engine (the Mac app sets OF_ENGINE_HOME): each version unpacks into <home>/<version>, and the
// <home>/current link points at the one to run. The engine has no dependencies, so unpacking is the whole install.
export async function installManaged(home, { version, tarball, fetchImpl = fetch, exec = spawnSync } = {}) {
  const dir = join(home, version), tmp = join(home, `.${version}.part`), file = join(tmpdir(), `outcome-factory-${version}-${process.pid}.tgz`);
  if (!existsSync(join(dir, 'package.json'))) {
    const res = await fetchImpl(tarball, { headers: { 'user-agent': 'outcome-factory' } });
    if (!res.ok) throw new Error(`download ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
    const r = exec('tar', ['-xzf', file, '-C', tmp, '--strip-components', '1'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    rmSync(file, { force: true });
    if (r.status !== 0) throw new Error(`unpack: ${String(r.stderr ?? '').trim()}`);
    if (JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8')).version !== version) throw new Error('the package is not the version it claims');
    // Health probe: the new code must start and name its version before the link switches to it. A version that
    // fails is removed, so the running version stays current.
    const probe = exec(process.execPath, [join(tmp, 'bin', 'of.mjs'), 'version'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    if (probe.status !== 0 || !String(probe.stdout ?? '').includes(version)) {
      rmSync(tmp, { recursive: true, force: true });
      throw new Error(`the new version is not healthy: ${String(probe.stderr || probe.error?.message || probe.stdout || '').trim().split('\n').slice(-1)[0]}`);
    }
    rmSync(dir, { recursive: true, force: true }); renameSync(tmp, dir);
  }
  const link = join(home, 'current'), next = join(home, '.current.next');
  rmSync(next, { force: true }); symlinkSync(version, next); renameSync(next, link); // the switch is one rename
  return dir;
}

// Check, and install when newer. Returns { state: 'current' | 'available' | 'installed' | 'failed', version?, error? }.
export async function update({ current = VERSION, install = true, managed = process.env.OF_ENGINE_HOME || null, exec = spawnSync, fetchImpl = fetch, repo = REPO, isGlobal = () => globalInstall({ exec }) } = {}) {
  let rel;
  try { rel = await latest({ repo, fetchImpl }); } catch (e) { return { state: 'failed', error: `check: ${e.message ?? e}` }; }
  if (!rel || compare(rel.version, current) <= 0) return { state: 'current', version: current };
  if (install && managed) {
    try { await installManaged(managed, { ...rel, fetchImpl, exec }); return { state: 'installed', version: rel.version }; }
    catch (e) { return { state: 'failed', version: rel.version, error: `install: ${e.message ?? e}` }; }
  }
  if (!install || !isGlobal()) return { state: 'available', version: rel.version };
  const r = exec('npm', ['install', '--global', '--no-fund', '--no-audit', rel.tarball], { encoding: 'utf8', timeout: NPM_TIMEOUT });
  if (r.status !== 0) return { state: 'failed', version: rel.version, error: r.error?.message ?? String(r.stderr ?? '').trim().split('\n').slice(-3).join(' ') };
  return { state: 'installed', version: rel.version };
}
