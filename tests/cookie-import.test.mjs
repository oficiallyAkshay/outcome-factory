import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readCookies, setCookies, importCookies, importState, keychainAnswered, decryptValue } from '../src/cookie-import.mjs';

const KEY_PASSWORD = ['made', 'up', 'password'].join('-');
const aesKey = pbkdf2Sync(KEY_PASSWORD, 'saltysalt', 1003, 16, 'sha1');
const keyProvider = async () => KEY_PASSWORD;
const encrypt = (host, value, { hash = true } = {}) => {
  const c = createCipheriv('aes-128-cbc', aesKey, Buffer.alloc(16, 0x20));
  const prefix = hash ? createHash('sha256').update(host).digest() : Buffer.alloc(32);
  return Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([prefix, Buffer.from(value)])), c.final()]);
};

function makeProfile(root, rows) {
  const dir = join(root, 'Default', 'Network');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)');
  for (const r of rows) ins.run(r.host, r.name, '', r.enc, '/', r.expires ?? 0, 1, 1, 1);
  db.close();
  return join(dir, 'Cookies');
}
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'cookie-import-'));
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
};
const fakeRelay = () => { const sent = []; return { sent, send: async (method, params) => { sent.push({ method, params }); return { success: true }; } }; };

test('a value encrypted with a known key is loaded into the relay with its value intact', async () => {
  const t = setup();
  try {
    makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'plain-test-value') }]);
    const cookies = await readCookies({ profileDir: t.root, from: 'Default', keyProvider });
    assert.equal(cookies.length, 1);
    assert.equal(cookies[0].value, 'plain-test-value');
    const relay = fakeRelay();
    await setCookies(relay, cookies, { only: ['example.com'] });
    assert.equal(relay.sent[0].method, 'Network.setCookie');
    assert.equal(relay.sent[0].params.value, 'plain-test-value');
    assert.equal(relay.sent[0].params.domain, '.example.com');
  } finally { t.done(); }
});

// Chrome keeps the expiry in microseconds since 1601: past the largest whole number JavaScript holds, so a plain read throws.
test('a cookie with a real Chrome expiry is read, with its expiry in seconds', async () => {
  const t = setup();
  try {
    makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'v'), expires: 13436029252543765n }]);
    const cookies = await readCookies({ profileDir: t.root, keyProvider });
    assert.deepEqual(cookies.map(c => [c.name, c.expires]), [['sid', 1791555652]]);
  } finally { t.done(); }
});

test('a value whose host hash differs is left out; a non-v10 value is skipped', async () => {
  const t = setup();
  try {
    const odd = Buffer.from('xxx-not-encrypted');
    makeProfile(t.root, [
      { host: '.example.com', name: 'a', enc: encrypt('.other.test', 'v') },
      { host: '.example.com', name: 'b', enc: odd },
      { host: '.example.com', name: 'c', enc: encrypt('.example.com', 'ok') },
    ]);
    const cookies = await readCookies({ profileDir: t.root, keyProvider });
    assert.deepEqual(cookies.map(c => c.name), ['c']);
    assert.equal(cookies.skipped, 2);
  } finally { t.done(); }
});

test('setCookies loads only the named sites, never the rest', async () => {
  const relay = fakeRelay();
  const mk = (domain, name) => ({ name, value: 'v', domain, path: '/', secure: true, httpOnly: false, sameSite: 'Lax', expires: 0 });
  const n = await setCookies(relay, [mk('.example.com', 'a'), mk('www.example.com', 'b'), mk('.notexample.com', 'c'), mk('.other.test', 'd')], { only: ['example.com'] });
  assert.equal(n, 2);
  assert.deepEqual(relay.sent.map(s => s.params.name), ['a', 'b']);
  assert.equal((await setCookies(relay, [mk('.example.com', 'z')], { only: [] })), 0);
});

test('decryptValue returns null on garbage', () => {
  assert.equal(decryptValue(Buffer.from('v10short'), aesKey, '.example.com'), null);
});

test('source file is the same before and after; the line holds counts only', async () => {
  const t = setup();
  try {
    const file = makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'secret-test-value') }]);
    const stateDir = join(t.root, 'state'); mkdirSync(stateDir);
    const before = statSync(file), listing = readdirSync(join(t.root, 'Default', 'Network')).sort();
    const relay = fakeRelay();
    const r = await importCookies({ profileDir: t.root, keyProvider, relay, only: ['example.com'], stateDir, now: () => 1000 });
    const after = statSync(file);
    assert.equal(after.size, before.size); assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ctimeMs, before.ctimeMs);
    assert.deepEqual(readdirSync(join(t.root, 'Default', 'Network')).sort(), listing);
    assert.equal(r.ok, true);
    const text = readFileSync(join(stateDir, 'browser-imports.jsonl'), 'utf8');
    assert.ok(!text.includes('secret-test-value'));
    const line = JSON.parse(text.trim());
    assert.deepEqual(Object.keys(line), ['at', 'ok', 'sites', 'cookies', 'skipped', 'prompt', 'same', 'kept']);
    assert.equal(line.ok, true); assert.equal(line.cookies, 1); assert.equal(line.sites, 1); assert.equal(line.same, true); assert.equal(line.prompt, false);
    assert.deepEqual(importState(stateDir), line);
  } finally { t.done(); }
});

test('a refused key writes ok:false prompt:true, loads nothing, and does not throw', async () => {
  const t = setup();
  try {
    makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'v') }]);
    const stateDir = join(t.root, 'state'); mkdirSync(stateDir);
    const relay = fakeRelay();
    const refuse = async () => { throw Object.assign(new Error('denied'), { refused: true }); };
    const r = await importCookies({ profileDir: t.root, keyProvider: refuse, relay, only: ['example.com'], stateDir, now: () => 5 });
    assert.equal(r.ok, false); assert.equal(r.prompt, true);
    assert.equal(relay.sent.length, 0);
    const line = importState(stateDir);
    assert.equal(line.ok, false); assert.equal(line.prompt, true); assert.equal(line.cookies, 0);
    // no second prompt within the hour
    let calls = 0;
    const again = await importCookies({ profileDir: t.root, keyProvider: async () => { calls++; return KEY_PASSWORD; }, relay, only: ['example.com'], stateDir, now: () => 5 + 60_000 });
    assert.equal(calls, 0); assert.equal(again.ok, false);
  } finally { t.done(); }
});

test('a held import writes no new line, so the hour runs from the refusal; an answer lifts the hold once', async () => {
  const t = setup();
  try {
    makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'v') }]);
    const stateDir = join(t.root, 'state'); mkdirSync(stateDir);
    let calls = 0;
    const at = time => importCookies({ profileDir: t.root, keyProvider: async () => { calls++; throw Object.assign(new Error('denied'), { refused: true }); }, relay: fakeRelay(), only: ['example.com'], stateDir, now: () => time });
    const lines = () => readFileSync(join(stateDir, 'browser-imports.jsonl'), 'utf8').trim().split('\n').length;
    await at(5);
    assert.equal((await at(1_800_000)).prompt, true);
    assert.deepEqual([calls, lines(), importState(stateDir).at], [1, 1, 5]);
    await at(5 + 3_600_001);
    assert.equal(calls, 2, 'an hour after the refusal the keychain is asked again');
    keychainAnswered(stateDir);
    await at(5 + 3_600_002);
    assert.equal(calls, 3, 'the answer lifts the hold');
    await at(5 + 3_600_003);
    assert.equal(calls, 3, 'once');
  } finally { t.done(); }
});

test('does not count the signed-in browser profile folder as a kept profile', async () => {
  const t = setup();
  try {
    const stateDir = join(t.root, 'state'); mkdirSync(stateDir);
    const browsers = join(t.root, 'browsers');
    for (const n of ['signed-in', 'old']) mkdirSync(join(browsers, n, 'Default'), { recursive: true });
    makeProfile(t.root, []);
    await importCookies({ profileDir: t.root, keyProvider, relay: fakeRelay(), only: ['example.com'], stateDir, browsersDir: browsers, liveDir: join(browsers, 'signed-in'), now: () => 1 });
    assert.equal(JSON.parse(readFileSync(join(stateDir, 'browser-imports.jsonl'), 'utf8').trim().split('\n').at(-1)).kept, 1);
  } finally { t.done(); }
});

test('keeps only the newest 1000 lines and counts kept profile folders', async () => {
  const t = setup();
  try {
    const stateDir = join(t.root, 'state'); mkdirSync(stateDir);
    writeFileSync(join(stateDir, 'browser-imports.jsonl'), Array.from({ length: 1005 }, (_, i) => JSON.stringify({ at: i, ok: true })).join('\n') + '\n');
    const browsers = join(t.root, 'browsers'); mkdirSync(join(browsers, 'a', 'Default'), { recursive: true }); mkdirSync(join(browsers, 'b'), { recursive: true });
    makeProfile(t.root, []);
    await importCookies({ profileDir: t.root, keyProvider, relay: fakeRelay(), only: ['example.com'], stateDir, browsersDir: browsers, now: () => 9999 });
    const lines = readFileSync(join(stateDir, 'browser-imports.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1000);
    assert.equal(JSON.parse(lines.at(-1)).kept, 1);
  } finally { t.done(); }
});

test('an import that fails says why, so the sign-in alarm names the cause', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { importOrThrow } = await import('../src/sign-in.mjs');
  const root = mkdtempSync(join(tmpdir(), 'of-noprofile-'));
  const line = await importCookies({ profileDir: join(root, 'none'), relay: { send: async () => ({ success: true }) }, only: ['example.test'], stateDir: join(root, 's'), browsersDir: root });
  assert.equal(line.ok, false);
  assert.equal(line.prompt, false);
  assert.match(line.error, /no cookie file/);
  await assert.rejects(importOrThrow(async () => line, {}), /the import did not finish: no cookie file/);
});

import { copyCookieFile } from '../src/cookie-import.mjs';
import { mkdtempSync as mkd, writeFileSync as wf, readFileSync as rf, rmSync as rm } from 'node:fs';
import { tmpdir as td } from 'node:os';
import { join as jn } from 'node:path';
import { test as t2 } from 'node:test';
import assert2 from 'node:assert/strict';

t2('a copy refused with EPERM falls back to a plain read and write, and a second refusal names Full Disk Access', () => {
  const d = mkd(jn(td(), 'cc-'));
  try {
    wf(jn(d, 'a'), 'bytes');
    const deny = () => { throw Object.assign(new Error('EPERM: operation not permitted, copyfile'), { code: 'EPERM' }); };
    copyCookieFile(jn(d, 'a'), jn(d, 'b'), deny);
    assert2.equal(rf(jn(d, 'b'), 'utf8'), 'bytes');
    assert2.throws(() => copyCookieFile(jn(d, 'missing'), jn(d, 'c'), deny), /Full Disk Access/);
    assert2.throws(() => copyCookieFile(jn(d, 'a'), jn(d, 'c'), () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }), /x/);
  } finally { rm(d, { recursive: true, force: true }); }
});

t2('a cookie import refused for want of Full Disk Access is raised as an owner alarm, any other failure as a fix alarm', async () => {
  const { importAlarm } = await import('../src/sign-in.mjs');
  const { classOf } = await import('../src/alarm-classes.mjs');
  const keys = [];
  importAlarm((k) => keys.push(k), 'demo-app', new Error("the import did not finish: macOS refuses the read of the Chrome cookie file (EPERM): give the engine's program Full Disk Access"));
  importAlarm((k) => keys.push(k), 'demo-app', new Error('the import did not finish: no cookie file in the profile folder'));
  assert2.deepEqual(keys, ['engine:sign-in-access:demo-app', 'engine:sign-in:demo-app']);
  assert2.equal(classOf(keys[0]), 'owner');
  assert2.equal(classOf(keys[1]), 'fix');
});

// A Chrome that is writing its cookie file leaves a hot rollback journal beside it. The copy holds that journal, and a read-only open of
// the copy must roll it back, which SQLite refuses: "attempt to write a readonly database". The copy is the import's own, so it is opened for writing.
test('a cookie file copied with a hot rollback journal is read from the copy', async () => {
  const t = setup();
  const file = makeProfile(t.root, [{ host: '.example.com', name: 'sid', enc: encrypt('.example.com', 'journal-test-value') }]);
  const live = new DatabaseSync(file);
  try {
    live.exec('PRAGMA cache_size=1; PRAGMA cache_spill=1');
    live.exec('BEGIN');
    live.exec("UPDATE cookies SET name = name || 'x'");
    const pad = live.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)');
    for (let i = 0; i < 400; i++) pad.run('.pad.test', `p${i}`, '', Buffer.alloc(800, i), '/', 0, 1, 1, 1);
    assert.ok(statSync(`${file}-journal`).size > 512, 'a journal is on disk');
    const cookies = await readCookies({ profileDir: t.root, from: 'Default', keyProvider });
    assert.ok(cookies.some(c => c.value === 'journal-test-value'));
  } finally { try { live.exec('ROLLBACK'); } catch {} live.close(); t.done(); }
});
