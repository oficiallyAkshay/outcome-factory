// Reads the owner's Chrome cookies (read only), decrypts them in memory and loads the ones of the sites a run names into the
// worker's own browser over DevTools. The owner's Chrome folder is never opened for writing: the cookie file is copied, with its
// -wal and -journal, to a temporary folder, read there, and the copy is deleted. A cookie value never reaches a log or a record.
import { execFile as execFileCb } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync, timingSafeEqual } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { keepCookie } from './write-block.mjs';

const execFileP = promisify(execFileCb);
export const IMPORT_FILE = 'browser-imports.jsonl';
export const KEEP_LINES = 1000;
const KEY_WAIT_MS = 5000, PROMPT_HOLD_MS = 3_600_000;
const SAME_SITE = { 0: 'None', 1: 'Lax', 2: 'Strict' };

// The Chrome Safe Storage password from the keychain. A refusal, a cancel or a read over 5 seconds is a prompt that needed the owner.
export async function keychainKey({ execFile = execFileP, timeoutMs = KEY_WAIT_MS } = {}) {
  try {
    const { stdout } = await execFile('/usr/bin/security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'], { timeout: timeoutMs });
    const key = String(stdout).replace(/\r?\n$/, '');
    if (!key) throw new Error('empty');
    return key;
  } catch (e) { throw Object.assign(new Error('the keychain did not give the key'), { refused: true, cause: e }); }
}

export const deriveKey = password => pbkdf2Sync(String(password), 'saltysalt', 1003, 16, 'sha1');

// The plain value of one v10/v11 value, or null when it does not decrypt or its host hash differs.
export function decryptValue(buf, key, hostKey) {
  try {
    const b = Buffer.from(buf ?? []);
    const tag = b.subarray(0, 3).toString('latin1');
    if (tag !== 'v10' && tag !== 'v11') return null;
    const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const plain = Buffer.concat([d.update(b.subarray(3)), d.final()]);
    if (plain.length < 32) return null;
    const want = createHash('sha256').update(String(hostKey)).digest();
    if (!timingSafeEqual(plain.subarray(0, 32), want)) return null;
    return plain.subarray(32).toString('utf8');
  } catch { return null; }
}

const cookieFiles = (profileDir, from) => [join(profileDir, from, 'Network', 'Cookies'), join(profileDir, from, 'Cookies')].filter(existsSync);
const signature = files => files.map(f => { try { const s = statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; } catch { return `${f}:gone`; } }).join('|');

// One file copy. macOS answers a clone-style copy of a protected file with EPERM; a plain read and write of the bytes can succeed where it does not.
// When that fails too, the error names the cause: the engine has no permission to read the owner's Chrome folder (Full Disk Access).
export function copyCookieFile(src, dst, copier = copyFileSync) {
  try { copier(src, dst); return; } catch (e) { if (e?.code !== 'EPERM' && e?.code !== 'EACCES') throw e; }
  try { writeFileSync(dst, readFileSync(src)); }
  catch (e) { throw Object.assign(new Error(`macOS refuses the read of the Chrome cookie file (${e?.code ?? 'EPERM'}): give the engine's program Full Disk Access`), { code: e?.code }); }
}

// [{ name, value, domain, path, secure, httpOnly, sameSite, expires }]; the array's `skipped` is the count left out (it did not decrypt).
export async function readCookies({ profileDir, from = 'Default', keyProvider = keychainKey, copyDir = tmpdir() } = {}) {
  const dir = resolve(String(profileDir).replace(/^~(?=\/|$)/, homedir()));
  const files = cookieFiles(dir, from);
  if (!files.length) throw new Error('no cookie file in the profile folder');
  const key = deriveKey(await keyProvider());
  const tmp = mkdtempSync(join(copyDir, 'of-cookies-'));
  try {
    const out = []; let skipped = 0;
    for (const [i, src] of files.entries()) {
      const copy = join(tmp, `c${i}`);
      copyCookieFile(src, copy);
      for (const ext of ['-wal', '-journal']) if (existsSync(src + ext)) copyCookieFile(src + ext, copy + ext);
      // The copy is the import's own, so it is opened for writing: a hot rollback journal or a WAL copied beside it is rolled back or
      // replayed there, and a read-only open of it fails with "attempt to write a readonly database". The source is never opened.
      for (const f of [copy, copy + '-wal', copy + '-journal']) if (existsSync(f)) chmodSync(f, 0o600);
      const db = new DatabaseSync(copy);
      try {
        // The expiry is past the largest whole number JavaScript holds, and a plain read of it throws: it is read as a REAL.
        for (const r of db.prepare('SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc AS REAL) AS expires_utc, is_secure, is_httponly, samesite FROM cookies').all()) {
          const value = r.value ? String(r.value) : decryptValue(r.encrypted_value, key, r.host_key);
          if (value == null) { skipped++; continue; }
          const expires = Number(r.expires_utc) > 0 ? Math.floor(Number(r.expires_utc) / 1e6) - 11644473600 : 0;
          out.push({ name: r.name, value, domain: r.host_key, path: r.path || '/', secure: !!r.is_secure, httpOnly: !!r.is_httponly, sameSite: SAME_SITE[r.samesite], expires });
        }
      } finally { db.close(); }
    }
    return Object.assign(out, { skipped });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

const inSite = (domain, site) => { const d = String(domain).replace(/^\./, '').toLowerCase(), s = String(site).replace(/^\./, '').toLowerCase(); return !!s && (d === s || d.endsWith(`.${s}`)); };

// Loads the cookies of the named sites only. A cookie of a refused kind of site (bank, broker, crypto, payment, tax) is never loaded, however the
// sites are named: the worker's browser never holds a login for one. relay.send(method, params) is the DevTools connection. Returns the count loaded.
export async function setCookies(relay, cookies, { only = [], refused = [] } = {}) {
  let n = 0;
  for (const c of cookies) {
    if (!only.some(s => inSite(c.domain, s)) || !keepCookie(c, refused)) continue;
    const params = { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly };
    if (c.sameSite) params.sameSite = c.sameSite;
    if (c.expires > 0) params.expires = c.expires;
    const r = await relay.send('Network.setCookie', params);
    if (r?.success !== false) n++;
  }
  return n;
}

const readLines = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
export function importState(stateDir) {
  const last = readLines(join(stateDir, IMPORT_FILE)).at(-1);
  try { return last ? JSON.parse(last) : null; } catch { return null; }
}

// Folders under the factory's browser folder that hold a Chrome profile, not counting the running worker browser's own data folder.
// The signed-in browser's own profile folder (liveDir) is in use, not kept: it is skipped too.
export function keptProfiles(browsersDir, workerDir, liveDir) {
  try {
    const skip = [workerDir, liveDir].filter(Boolean).map(d => resolve(String(d).replace(/^~(?=\/|$)/, homedir())));
    return readdirSync(browsersDir, { withFileTypes: true }).filter(e => e.isDirectory() && !skip.includes(resolve(browsersDir, e.name))
      && (existsSync(join(browsersDir, e.name, 'Default')) || existsSync(join(browsersDir, e.name, 'Local State')))).length;
  } catch { return 0; }
}

function saveLines(stateDir, change) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const file = join(stateDir, IMPORT_FILE);
    writeFileSync(file, change(readLines(file)).slice(-KEEP_LINES).join('\n') + '\n');
  } catch { /* a line that cannot be written never stops the import */ }
}
const writeLine = (stateDir, line) => saveLines(stateDir, lines => [...lines, JSON.stringify(line)]);

// Whether the keychain is left alone at `at`: it refused within the hour, and the owner has not answered its question since.
export const importHeld = (last, at) => !!last?.prompt && !last.answered && at - last.at < PROMPT_HOLD_MS;
// The owner answered the keychain question: the next import reads the keychain, and its own line says how that went.
export function keychainAnswered(stateDir) {
  const last = importState(stateDir);
  if (last?.prompt) saveLines(stateDir, lines => [...lines.slice(0, -1), JSON.stringify({ ...last, answered: true })]);
}

// One import: read, decrypt, load the named sites, write one line. Never throws. No second keychain prompt within the hour of a refusal, and
// an import held for that writes no line, so the hour runs from the refusal.
export async function importCookies({ profileDir, from = 'Default', keyProvider = keychainKey, relay, only = [], refused = [], stateDir, browsersDir = join(homedir(), '.outcome-factory', 'browser'), workerDir, liveDir, now = Date.now, copyDir } = {}) {
  const at = now();
  const line = { at, ok: false, sites: only.length, cookies: 0, skipped: 0, prompt: false, same: true, kept: keptProfiles(browsersDir, workerDir, liveDir) };
  const last = stateDir ? importState(stateDir) : null;
  const src = () => signature(cookieFiles(resolve(String(profileDir).replace(/^~(?=\/|$)/, homedir())), from));
  const before = src(), held = importHeld(last, at);
  try {
    if (held) { line.prompt = true; }
    else {
      const cookies = await readCookies({ profileDir, from, keyProvider, ...(copyDir && { copyDir }) });
      line.ok = true; line.skipped = cookies.skipped;
      line.cookies = await setCookies(relay, cookies, { only, refused });
    }
  } catch (e) {
    line.ok = false;
    line.prompt = !!e?.refused || /keychain/.test(String(e?.message));
    if (!line.prompt) line.error = String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 120);
  }
  line.same = src() === before;
  if (stateDir && !held) writeLine(stateDir, line);
  return line;
}
