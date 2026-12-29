// Updates: find a newer release on GitHub, install it with npm, and restart the engine without stopping work.
// The restart hands running jobs over (controller.handoff): they keep running, and the new engine leaves them
// alone while they hold their claim. Nothing waits for work to finish, and no finished step runs again.
import { execFile, spawn } from 'node:child_process';
import { readFileSync, realpathSync, mkdirSync, mkdtempSync, rmSync, renameSync, symlinkSync, existsSync, writeFileSync, lstatSync, readlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './schema.mjs';
import { checkDamage } from './db.mjs';

const NPM_TIMEOUT = 5 * 60_000; // the one runner below is async: the API and the tick keep running while npm, tar or init works
import { http, run as outboundRun } from '../adapters/outbound.mjs';
// The update's calls go through src/outbound.mjs, so a refused one is logged; its answer shape is the one the callers read.
const run = (c, a, o) => outboundRun({ call: 'update', target: 'engine' }, c, a, o).then(stdout => ({ status: 0, error: null, stdout, stderr: '' }), error => ({ status: error.code ?? 1, error, stdout: error.out ?? '', stderr: error.err ?? '' }));
const outFetch = (url, init) => http({ call: 'update', target: 'engine', timeout: 120_000 }, url, init);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
export const VERSION = pkg.version;
// Where releases come from: OF_RELEASE_REPO, else release.json, which the release workflow writes into the package
// (owner/name of the repository it ran in). A copy from git has neither and does not look for updates.
const stamped = (() => { try { return JSON.parse(readFileSync(join(ROOT, 'release.json'), 'utf8')).repo ?? null; } catch { return null; } })();
export const REPO = process.env.OF_RELEASE_REPO || stamped;
// How often serve checks for a release, in hours: "everyHours" when an existing config sets it, else "everyMinutes", else 1 minute.
// Every merge is released, so a fix reaches a running engine as soon as it is out. The look reads one redirect (`newestVersion`), which GitHub
// does not count against the 60 API reads an hour of an address.
export const updateHours = (u = {}) => u.everyHours ?? (u.everyMinutes ?? 1) / 60;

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

// An answer that carries a rate or write limit sign (x-ratelimit-remaining 0, retry-after) is no refusal.
const limitSign = res => res.headers?.get?.('x-ratelimit-remaining') === '0' || !!res.headers?.get?.('retry-after');

// A release whose note has the line "Urgent: yes" repairs a fault that holds merges or starts: it is never held back (see `pace`).
export const urgentNote = body => /^\s*urgent:\s*yes\b/im.test(String(body ?? ''));

// A release is installed as soon as it is seen: there is no gap between updates unless "minMinutes" sets one. With a gap, a release that comes
// within it waits, and the check that follows takes the newest release once. An urgent release (its note says so, or a fault that holds
// merges or starts is open) goes at once. Returns the ms to wait, or 0 to update now.
export const MIN_GAP_MS = 0;
export function pace({ now = Date.now(), lastAt = null, urgent = false, minGapMs = MIN_GAP_MS } = {}) {
  if (urgent || lastAt == null || !(minGapMs > 0)) return 0;
  return Math.max(0, lastAt + minGapMs - now);
}

// The version of the newest release, from the redirect of its page; null with no release.
export async function newestVersion({ repo = REPO, fetchImpl = outFetch } = {}) {
  if (!repo) return null;
  const res = await fetchImpl(`https://github.com/${repo}/releases/latest`, { method: 'HEAD', redirect: 'manual', headers: { 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  const to = res.headers?.get?.('location');
  if (!to) throw Object.assign(new Error(`the release page answered ${res.status}`), { status: res.status, ...(limitSign(res) && { limited: true }) });
  return /\/releases\/tag\/v?([^/?#]+)$/.exec(to)?.[1] ?? null;
}

export async function latest({ repo = REPO, fetchImpl = outFetch } = {}) {
  if (!repo) return null;
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error(`the release answer was ${res.status}`), { status: res.status, ...(limitSign(res) && { limited: true }) });
  const rel = await res.json();
  const asset = (rel.assets ?? []).find(a => /^outcome-factory-.*\.tgz$/.test(a.name));
  return asset ? { version: String(rel.tag_name).replace(/^v/, ''), tarball: asset.browser_download_url, ...(/^sha256:[0-9a-f]{64}$/.test(asset.digest) && { digest: asset.digest.slice(7) }), ...(urgentNote(rel.body) && { urgent: true }) } : null;
}

// The notes feed (schemas/notes.json) of the newest release: app and engine notes, newest first, which the release
// workflow carries from release to release (scripts/release-notes.mjs). Null when there is no repository, release or feed.
export async function notesFeed({ repo = REPO, fetchImpl = outFetch } = {}) {
  if (!repo) return null;
  const res = await fetchImpl(`https://github.com/${repo}/releases/latest/download/notes.json`, { headers: { 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the notes feed answer was ${res.status}`);
  const feed = await res.json();
  const errors = validate('notes', feed);
  if (errors.length) throw new Error(`the notes feed does not fit its schema: ${errors[0].path} ${errors[0].message}`);
  return feed;
}

// A note's drawn picture, a file of one of the repository's releases (tag, name), as its bytes. GitHub serves a release file as
// application/octet-stream, and a browser draws no svg under that type, so the engine reads it and serves it as an svg
// (GET /api/notes/pictures/:tag/:name). Only a file that starts as an svg and is at most 512 KB is kept; anything else throws.
export const PICTURE_MAX = 512 * 1024;
const SVG_START = /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i;
export async function notePicture(tag, name, { repo = REPO, fetchImpl = outFetch } = {}) {
  if (!repo) throw new Error('this engine has no release repository');
  const res = await fetchImpl(`https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, { headers: { 'user-agent': 'outcome-factory' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw Object.assign(new Error(`the picture answer was ${res.status}`), { status: res.status === 404 ? 404 : 502 });
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > PICTURE_MAX) throw Object.assign(new Error('the picture is larger than 512 KB'), { status: 502 });
  if (!SVG_START.test(data.toString('utf8', 0, 4096))) throw Object.assign(new Error('the picture is no svg'), { status: 502 });
  return data;
}

// The notes the installed package holds (notes/notes.json and notes/pictures/<tag>/<name>, made by scripts/release-notes.mjs before
// the package is packed): only the entries up to the installed version, each with `svg`, the text of its picture. Read from disk with
// no network. Null when the package holds no feed (a checkout, or a version released before the notes were packed).
export function packedNotes({ root = ROOT, version = VERSION } = {}) {
  let feed;
  try { feed = JSON.parse(readFileSync(join(root, 'notes', 'notes.json'), 'utf8')); } catch { return null; }
  if (validate('notes', feed).length) return null;
  const entries = feed.entries.filter(e => compare(e.version, version) <= 0).map(e => {
    const m = typeof e.picture === 'string' ? e.picture.match(/\/releases\/download\/([^/]+)\/([^/]+)$/) : null;
    if (!m || !/^[\w.-]{1,64}$/.test(m[1]) || !/^[\w.-]{1,200}\.svg$/.test(m[2]) || /^\.+$/.test(m[1])) return e;
    try { return { ...e, svg: readFileSync(join(root, 'notes', 'pictures', m[1], m[2]), 'utf8') }; } catch { return e; }
  });
  return { entries };
}
// A packed picture by release tag and file name, as bytes; null when the package holds none.
export function packedPicture(tag, name, { root = ROOT } = {}) {
  if (!/^[\w.-]{1,64}$/.test(tag) || /^\.+$/.test(tag) || !/^[\w.-]{1,200}\.svg$/.test(name)) return null;
  try { return readFileSync(join(root, 'notes', 'pictures', tag, name)); } catch { return null; }
}

// The entries of a feed newer than a version (all when since is null), newest first.
export const notesSince = (feed, since = null) =>
  (feed?.entries ?? []).filter(e => since === null || compare(e.version, since) > 0).sort((a, b) => compare(b.version, a.version));

async function globalInstall({ root = ROOT, exec = run } = {}) {
  const r = await exec('npm', ['root', '-g'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
  if (r.status !== 0) return false;
  try { return realpathSync(root).startsWith(realpathSync(r.stdout.trim()) + sep); } catch { return false; }
}

// Whether the code in `dir` runs: it makes a scratch config with its own `init`, serves it on a spare port with a
// scratch home (so it meets no claim, database or log of the running engine), and must answer /api/version with
// `version`. With `db` (the live work database), it then opens a copy of it with that code and must answer the board's
// reads (`probe-db`): a release that cannot read an existing database fails here, not after the switch (0.55.0 did).
// Resolves to null when healthy, else the reason.
const COPY_DB = `const { DatabaseSync } = require('node:sqlite'); const [db, copy] = process.argv.slice(1);
const live = new DatabaseSync(db, { readOnly: true });
try { live.exec('PRAGMA busy_timeout=5000'); live.exec("VACUUM INTO '" + copy.replaceAll("'", "''") + "'"); } finally { live.close(); }
// The copy's emptied rows point to stored files, which stay where they are: the copy is told where (src/blobs.mjs).
const made = new DatabaseSync(copy);
try { made.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES ('files_from',?)").run(require('node:path').resolve(db) + '.files'); }
catch (e) { if (!/no such table/.test(e.message)) throw e; } finally { made.close(); }`;
async function probe(dir, version, { timeout = 30_000, db = null, config: live = null, copyTimeout = 5 * 60_000 } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'of-probe-')), bin = join(dir, 'bin', 'of.mjs');
  // A crash's last line is node's version, so the reason is the first line that names an error.
  const why = t => { const ls = String(t ?? '').trim().split('\n'); return ls.find(l => /Error\b/.test(l)) ?? ls.pop(); };
  const env = { ...process.env, HOME: tmp, OF_HOME: join(tmp, 'home') };
  for (const k of ['OF_PORT', 'OF_SUPERVISED', 'OF_REPLACES_PID', 'OF_ENGINE_HOME', 'LINEAR_API_KEY']) delete env[k];
  const config = join(tmp, 'cfg', 'outcome-factory.json');
  // A stop cuts the drain at its bound and exits while this probe may still run: the exit kills the probe's children and
  // removes its scratch folder, so no second engine keeps running on a scratch home. Exit handlers are synchronous.
  const kids = new Set();
  const atExit = () => { for (const c of kids) try { c.kill('SIGKILL'); } catch {} try { rmSync(tmp, { recursive: true, force: true }); } catch {} };
  process.once('exit', atExit);
  const runKid = (c, a, o) => new Promise(ok => { const k = execFile(c, a, o, (error, stdout, stderr) => { kids.delete(k); ok({ status: error ? (error.code ?? 1) : 0, error, stdout, stderr }); }); kids.add(k); });
  try {
    const init = await runKid(process.execPath, [bin, 'init', dirname(config)], { env, encoding: 'utf8', timeout });
    if (init.status !== 0) return `init exited ${init.status ?? init.error?.message}: ${why(init.stderr)}`;
    const child = spawn(process.execPath, [bin, 'serve', '--port', '0', '--config', config], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    kids.add(child);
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
      if (got.version !== version) return `/api/version answered ${JSON.stringify(got)}`;
    } finally {
      // Wait for the exit, not only send the kill: a stop drains this probe, and an engine that exits before its child is reaped leaves it in the process table.
      if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(ok => child.once('exit', ok)); child.kill('SIGKILL'); await gone; }
    }
    // The live settings file, loaded read only with the new code (`probe-config`): a release that refuses a setting of the running engine
    // would die in a loop after the switch. It starts no adapter, takes no claim and writes nothing.
    if (live && existsSync(live)) {
      const cfg = await runKid(process.execPath, [bin, 'probe-config', live], { env, encoding: 'utf8', timeout });
      if (cfg.status !== 0) return `version ${version} refuses the live settings: ${String(cfg.stderr || cfg.stdout || '').trim().split('\n')[0].replace(/^probe-config Error: /, '')}`;
    }
    if (!db || !existsSync(db)) return null;
    // VACUUM INTO from a read-only connection: the copy holds every committed write (the WAL's too), and the live file is not written.
    // It runs in a child process with a time limit: on the engine thread a large or locked database held every timer and request.
    const copy = join(tmp, 'work.db');
    const made = await runKid(process.execPath, ['--no-warnings', '-e', COPY_DB, db, copy], { encoding: 'utf8', timeout: copyTimeout });
    if (made.status !== 0) return `the work database could not be copied: ${made.error?.killed ? `no copy after ${copyTimeout / 1000} s` : why(made.stderr) || made.error?.message}`;
    // The live file's damage check, before the switch: the new engine refuses to start on a damaged file. The copy cannot show all
    // damage, as VACUUM INTO writes a new file.
    try {
      const damaged = await checkDamage(db, { timeout: copyTimeout, onChild: c => { kids.add(c); c.once('close', () => kids.delete(c)); } });
      if (damaged) return `the work database ${damaged}`;
    } catch (e) { return `the work database could not be checked: ${e.message}`; }
    const read = await runKid(process.execPath, [bin, 'probe-db', copy], { env, encoding: 'utf8', timeout });
    return read.status === 0 ? null : `the work database: ${why(read.stderr || read.stdout)}`;
  } finally { process.removeListener('exit', atExit); rmSync(tmp, { recursive: true, force: true }); }
}

// Ends `work` after `ms` whatever it does: a body that stops half way does not always end by its signal, and one update that never
// ends holds every later one (the timer and the app's button share it).
const DOWNLOAD_MS = 5 * 60_000;
async function bounded(ms, what, work) {
  const stop = new AbortController();
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => { const e = new Error(`${what} did not finish within ${Math.round(ms / 1000)} s`); no(e); stop.abort(e); }, ms); });
  try { return await Promise.race([work(stop.signal), late]); } finally { clearTimeout(timer); }
}

// A release is unpacked with tar, so its optional dependencies (the browser driver of the planted chat press) are not there until npm
// installs them beside it. A failed install is not an update failure: the engine runs, and the press says the driver is missing.
async function bringDrivers(dir, exec) {
  let wanted = [];
  try { wanted = Object.keys(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).optionalDependencies ?? {}); } catch {}
  if (!wanted.length || wanted.every(n => existsSync(join(dir, 'node_modules', n, 'package.json')))) return;
  await exec('npm', ['install', '--omit=dev', '--no-fund', '--no-audit', '--no-package-lock', '--ignore-scripts'], { cwd: dir, encoding: 'utf8', timeout: NPM_TIMEOUT });
}

// An app-managed engine (the Mac app sets OF_ENGINE_HOME): each version unpacks into <home>/<version>, and the <home>/current link
// points at the one to run. The new version must pass `check` (the probe) before the link moves; if not, it is removed.
async function installManaged(home, { version, tarball, digest, fetchImpl = outFetch, exec = run, check = probe, db = null, config = null, downloadMs = DOWNLOAD_MS } = {}) {
  const dir = join(home, version), tmp = join(home, `.${version}.part`), file = join(tmpdir(), `outcome-factory-${version}-${process.pid}.tgz`);
  if (!existsSync(join(dir, 'package.json'))) {
    const bytes = await bounded(downloadMs, 'the download', async signal => {
      const res = await fetchImpl(tarball, { headers: { 'user-agent': 'outcome-factory' }, signal });
      if (!res.ok) throw new Error(`download ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });
    if (digest && createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('the download does not match the SHA-256 the release states');
    writeFileSync(file, bytes);
    rmSync(tmp, { recursive: true, force: true }); mkdirSync(tmp, { recursive: true });
    const r = await exec('tar', ['-xzf', file, '-C', tmp, '--strip-components', '1'], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    rmSync(file, { force: true });
    if (r.status !== 0) throw new Error(`unpack: ${String(r.stderr ?? '').trim()}`);
    if (JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8')).version !== version) throw new Error('the package is not the version it claims');
    rmSync(dir, { recursive: true, force: true }); renameSync(tmp, dir);
  }
  await bringDrivers(dir, exec); // a version unpacked by an earlier engine has none: it gets them too
  const link = join(home, 'current');
  const live = () => { try { return readlinkSync(link) === version; } catch { return false; } };
  const bad = await check(dir, version, { db, config });
  // A version the link already points at is what the next start runs: a failed second check never removes it.
  if (bad) { if (!live()) rmSync(dir, { recursive: true, force: true }); throw Object.assign(new Error(bad), { check: true }); }
  const next = join(home, '.current.next'); rmSync(next, { force: true }); symlinkSync(version, next); renameSync(next, link);
  return dir;
}

// The `outcome-factory` command of an app-managed engine: <dir>/outcome-factory links to <home>/current/bin/of.mjs, so it runs the
// current version after every update. ~/.local/bin is on the engine's PATH and on the PATH the boards give their jobs.
// A command there that is not a link into <home> (an npm global install, another program) is left as it is, and said.
export const commandDir = () => join(homedir(), '.local', 'bin');
export function linkCommand(home, dir = commandDir()) {
  const target = join(home, 'current', 'bin', 'of.mjs'), link = join(dir, 'outcome-factory');
  let was = null;
  try { was = lstatSync(link).isSymbolicLink() ? readlinkSync(link) : ''; } catch {}
  if (was === target) return null;
  const dead = was && !existsSync(link); // a link whose target is gone (a deleted temp engine home) is no program's command: it is replaced
  if (was !== null && !dead && !was.startsWith(home + sep)) return `${link} is another program's command: left as it is`;
  try {
    mkdirSync(dir, { recursive: true });
    const next = join(dir, '.outcome-factory.next'); rmSync(next, { force: true }); symlinkSync(target, next); renameSync(next, link);
    return null;
  } catch (e) { return `${link}: ${e.message ?? e}`; }
}

// Either way the new code passes `check` before it replaces the running copy: a failed check changes nothing.
// `peek` (the timed check) reads the cheap redirect first and asks the API only when it names a newer release.
// `db` is the live work database: the check opens a copy of it with the new code; `config` is the live settings file, which it loads with the new code. `bin` (app-managed only): link the command there.
export async function update({ current = VERSION, install = true, peek = false, managed = process.env.OF_ENGINE_HOME || null, bin = null, exec = run, fetchImpl = outFetch, repo = REPO, isGlobal = () => globalInstall({ exec }), check = probe, db = null, config = null, hold = null, downloadMs } = {}) {
  let rel;
  try {
    if (peek) { const v = await newestVersion({ repo, fetchImpl }); if (!v || compare(v, current) <= 0) return { state: 'current', version: current }; }
    rel = await latest({ repo, fetchImpl });
  } catch (e) { return { state: 'failed', error: `check: ${e.message ?? e}`, ...(e.status && { status: e.status, ...(e.limited && { limited: true }) }) }; }
  if (!rel || compare(rel.version, current) <= 0) return { state: 'current', version: current };
  const wait = install && hold ? hold(rel) : 0; // hold: the ms this release waits (see pace); the next check takes the newest one
  if (wait > 0) return { state: 'held', version: rel.version, waitMs: wait };
  if (install && managed) {
    try {
      await installManaged(managed, { ...rel, fetchImpl, exec, check, db, config, downloadMs });
      const command = bin ? linkCommand(managed, bin) : null; // bin: the folder of the outcome-factory command (null: tests, no link)
      return { state: 'installed', version: rel.version, ...(command ? { command } : {}) };
    }
    catch (e) { return { state: 'failed', version: rel.version, error: `${e.check ? 'check' : 'install'}: ${e.message ?? e}` }; }
  }
  if (!install || !await isGlobal()) return { state: 'available', version: rel.version };
  const npm = async args => { const r = await exec('npm', ['install', ...args, '--no-fund', '--no-audit', rel.tarball], { encoding: 'utf8', timeout: NPM_TIMEOUT });
    return r.status === 0 ? null : r.error?.message ?? String(r.stderr ?? '').trim().split('\n').slice(-3).join(' '); };
  const stage = mkdtempSync(join(tmpdir(), 'of-stage-'));
  try {
    const bad = await npm(['--prefix', stage]) ?? await check(join(stage, 'node_modules', 'outcome-factory'), rel.version, { db, config }).then(e => e && `check: ${e}`);
    if (bad) return { state: 'failed', version: rel.version, error: bad };
  } finally { rmSync(stage, { recursive: true, force: true }); }
  const err = await npm(['--global']);
  return err ? { state: 'failed', version: rel.version, error: err } : { state: 'installed', version: rel.version };
}
