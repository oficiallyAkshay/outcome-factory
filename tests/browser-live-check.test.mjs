import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { chromePath } from '../scripts/chrome.mjs';
import {
  CHECKS, buildResult, exitCode, parseLsappinfo, parseFrontPid, parseLsof, parsePs, classifyClient, findOwnerChrome, descendants,
  parseSites, scrub, noDock, noWindow, pictureCheck, chromeUntouched, startedOnProfile, noValues, apart, finish, runCheck, browserCheckLive, systemProbes,
} from '../src/browser-live-check.mjs';

const VALUE = ['made', 'up', 'cookie', 'value', '1'].join('-');
const allOk = () => CHECKS.map(name => ({ name, ok: true, why: 'fine' }));

// --- the result file and the exit code --------------------------------------------------------------------------------
test('the result holds way import and the 9 checks in order, each with name, ok and why', () => {
  const r = buildResult(allOk(), 1_000_000);
  assert.deepEqual(Object.keys(r), ['at', 'way', 'checks']);
  assert.equal(r.way, 'import');
  assert.deepEqual(r.checks.map(c => c.name), CHECKS);
  assert.deepEqual(Object.keys(r.checks[0]), ['name', 'ok', 'why']);
  assert.equal(exitCode(r), 0);
});

test('a run with one failed check exits 1, and a check that did not run counts as failed', () => {
  const some = allOk(); some[7] = { name: 'link-apart', ok: false, why: 'the link reached the worker\'s browser' };
  assert.equal(exitCode(buildResult(some, 1)), 1);
  assert.equal(exitCode(buildResult(allOk().slice(0, 8), 1)), 1);
  assert.equal(buildResult(allOk().slice(0, 8), 1).checks[8].ok, false);
  assert.equal(exitCode({ ...buildResult(allOk(), 1), leftover: true }), 1);
});

test('a cookie value planted in the output fails no-values, and the run exits 1', () => {
  const sites = [{ name: 'Acme', address: 'https://acme.example.com/', signedInMark: 'x' }, { name: 'Beta', address: 'https://beta.example.com/', signedInMark: 'y' }];
  const run = { checks: allOk().filter(c => c.name !== 'no-values'), captured: [`the engine logged ${VALUE}`], values: [VALUE], leftover: false };
  const out = finish(run, { at: 5, sites });
  const nv = out.result.checks.find(c => c.name === 'no-values');
  assert.equal(nv.ok, false);
  assert.ok(!JSON.stringify(out.result).includes(VALUE) && !out.lines.join('\n').includes(VALUE));
  assert.equal(exitCode(out.result), 1);
  assert.equal(exitCode(finish({ ...run, captured: [] }, { at: 5, sites }).result), 0);
});

test('no-values finds a value in each of the three places and ignores values too short to scan', () => {
  for (const place of ['the result file', 'the output', 'the log']) {
    const r = noValues({ 'the result file': 'a', 'the output': 'b', 'the log': 'c', [place]: `x ${VALUE} y` }, [VALUE]);
    assert.equal(r.ok, false); assert.match(r.why, new RegExp(place)); assert.ok(!r.why.includes(VALUE));
  }
  assert.equal(noValues({ 'the log': 'abc 1 abc' }, ['1']).ok, true);
});

test('scrub names sites "site 1" and "site 2" and hides a value, an address and a host', () => {
  const sites = [{ name: 'Acme Mail', address: 'https://mail.acme.example.com/inbox', signedInMark: 'm' }, { name: 'Beta', address: 'https://beta.example.org/', signedInMark: 'n' }];
  const t = scrub(`Acme Mail failed at https://mail.acme.example.com/inbox; host mail.acme.example.com; beta.example.org; ${VALUE}`, sites, [VALUE]);
  assert.equal(t, 'site 1 failed at site 1; host site 1; site 2; [value]');
});

test('the sites file needs two sites, each with a name, an address and a mark', () => {
  const ok = JSON.stringify([{ name: 'a', address: 'https://a.example.com', signedInMark: 'm' }, { name: 'b', address: 'https://b.example.com', signedInMark: 'n' }]);
  assert.equal(parseSites(ok).length, 2);
  assert.throws(() => parseSites('nope'), /not JSON/);
  assert.throws(() => parseSites('[]'), /two sites/);
  assert.throws(() => parseSites(JSON.stringify([{ name: 'a', address: 'https://a.example.com' }, { name: 'b', address: 'https://b.example.com', signedInMark: 'n' }])), /signedInMark/);
  assert.throws(() => parseSites(JSON.stringify([{ name: 'a', address: 'nope', signedInMark: 'm' }, { name: 'b', address: 'https://b.example.com', signedInMark: 'n' }])), /web address/);
});

// --- texts of the system ---------------------------------------------------------------------------------------------------
test('lsappinfo, lsof and ps texts are read', () => {
  const ls = ' 1) "Google Chrome" ASN:0x0-0x1:\n    bundle path="/Applications/Google Chrome.app"\n    pid = 501 type="Foreground" flavor=3\n 2) "Google Chrome for Testing" ASN:0x0-0x2:\n    pid = 777 type="BackgroundOnly" flavor=3\n';
  assert.deepEqual(parseLsappinfo(ls), [{ name: 'Google Chrome', pid: 501, type: 'Foreground' }, { name: 'Google Chrome for Testing', pid: 777, type: 'BackgroundOnly' }]);
  assert.equal(parseFrontPid('"pid"=1282'), 1282);
  assert.deepEqual(parseLsof('p42\ncnode\np43\ncGoogle Chrome\n'), [{ pid: 42, command: 'node' }, { pid: 43, command: 'Google Chrome' }]);
  const ps = '  1 0 /sbin/launchd\n 501 1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n 502 501 /x/Google Chrome Helper --type=renderer\n 777 1 /opt/chrome-for-testing --headless=new --user-data-dir=/tmp/w\n';
  const procs = parsePs(ps);
  assert.equal(procs.length, 4);
  assert.equal(findOwnerChrome(procs), 501);
  assert.equal(findOwnerChrome(procs.filter(p => p.pid !== 501)), null);
  assert.deepEqual(descendants(procs, 501), [501, 502]);
  assert.equal(classifyClient('/opt/chrome --user-data-dir=/tmp/w/data', ['/tmp/w']), 'hidden');
  assert.equal(classifyClient('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['/tmp/w']), 'other');
});

// --- each check with a planted failure -------------------------------------------------------------------------------------
test('no-dock: a foreground app among the worker\'s processes fails', () => {
  const apps = [{ name: 'w', pid: 7, type: 'BackgroundOnly' }, { name: 'owner', pid: 9, type: 'Foreground' }];
  assert.equal(noDock(apps, [7, 8]).ok, true);
  assert.equal(noDock([{ name: 'w', pid: 7, type: 'Foreground' }], [7]).ok, false);
});
test('no-window: a window or a changed front app fails', () => {
  assert.equal(noWindow({ windows: 0, frontAfter: 9, tree: [5, 6] }).ok, true); // another app in front
  assert.equal(noWindow({ windows: 1, frontAfter: 9, tree: [5, 6] }).ok, false);
  assert.equal(noWindow({ windows: 0, frontAfter: 6, tree: [5, 6] }).ok, false); // the worker's own process in front
  assert.equal(noWindow({ windows: 0, frontAfter: null, tree: [5, 6] }).ok, true); // unreadable: no fault
  assert.equal(noWindow({ windows: NaN, frontAfter: 9, tree: [5] }).ok, false);
});

const png = (w, h, pixel) => {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y), o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  const chunk = (tag, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(tag, 4, 'latin1'); d.copy(b, 8); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
test('pictures: a flat colour, a missing or an unreadable picture fails', () => {
  const flat = png(8, 8, () => [255, 255, 255]), drawn = png(8, 8, (x, y) => (x + y) % 2 ? [0, 0, 0] : [255, 255, 255]);
  assert.equal(pictureCheck([drawn, drawn]).ok, true);
  assert.match(pictureCheck([drawn, flat]).why, /site 2 is one flat colour/);
  assert.match(pictureCheck([null, drawn]).why, /site 1 has no readable picture/);
  assert.equal(pictureCheck([Buffer.from('not a png'), drawn]).ok, false);
});
test('chrome-untouched: each change of his Chrome fails', () => {
  const base = { pid: 501, cookie: { name: '/Default/Network/Cookies', size: 100 }, entries: ['Local State', 'Default/Cookies'] };
  assert.equal(chromeUntouched({ before: base, after: { ...base }, started: 0 }).ok, true);
  assert.equal(chromeUntouched({ before: { ...base, pid: null }, after: { ...base, pid: null }, started: 0 }).ok, true);
  assert.equal(chromeUntouched({ before: base, after: { ...base, pid: 999 }, started: 0 }).ok, false);
  assert.equal(chromeUntouched({ before: { ...base, pid: null }, after: base, started: 0 }).ok, false);
  assert.equal(chromeUntouched({ before: base, after: base, started: 1 }).ok, false);
  assert.equal(chromeUntouched({ before: base, after: { ...base, entries: [...base.entries, 'Default/of-check.tmp'] }, started: 0 }).ok, false);
  assert.equal(chromeUntouched({ before: base, after: { ...base, cookie: { ...base.cookie, size: 101 } }, started: 0 }).ok, false);
  assert.equal(chromeUntouched({ before: base, after: { ...base, cookie: { ...base.cookie, name: '/Default/Cookies' } }, started: 0 }).ok, false);
});
test('chrome-untouched: only new processes on his folder that are not his own Chrome count', () => {
  const root = '/Users/x/Library/Application Support/Google/Chrome';
  const before = parsePs(` 501 1 /App/Google Chrome --user-data-dir=${root}\n`);
  const own = parsePs(` 501 1 /App/Google Chrome --user-data-dir=${root}\n 502 501 helper --type=renderer --user-data-dir=${root}\n`);
  assert.equal(startedOnProfile(before, own, root, 501), 0);
  const stranger = parsePs(` 501 1 /App/Google Chrome --user-data-dir=${root}\n 900 1 /opt/chrome --user-data-dir=${root}\n`);
  assert.equal(startedOnProfile(before, stranger, root, 501), 1);
  assert.equal(startedOnProfile([], parsePs(` 900 1 /opt/chrome --user-data-dir=${root}\n`), root, null), 1);
  assert.equal(startedOnProfile([], parsePs(` 900 1 /opt/chrome --user-data-dir=${root}/Default\n`), root, null), 1);
  // Chrome for Testing keeps its crash reports in a folder beside his whose name starts the same.
  assert.equal(startedOnProfile([], parsePs(` 901 1 /opt/helper --database=${root} for Testing/Crashpad --url=x\n`), root, null), 0);
});
test('the check opens its pages in the background, so the owner keeps the window he works in', async () => {
  const ran = [];
  await systemProbes({ run: async (c, a) => { ran.push([c, ...a]); return ''; } }).open('http://127.0.0.1:1/link');
  assert.deepEqual(ran, [['open', '-g', 'http://127.0.0.1:1/link']]);
});
test('link-apart and file-apart: a request from the worker\'s browser or none at all fails', () => {
  assert.equal(apart('link', { asked: true, client: 'other' }).ok, true);
  assert.equal(apart('link', { asked: true, client: 'hidden' }).ok, false);
  assert.equal(apart('file', { asked: false }).ok, false);
});

// --- the run, with a made-up Chrome folder, stand-in sites and the browser of chromePath() ------------------------------------
const KEY_PASSWORD = ['made', 'up', 'password'].join('-');
const aesKey = pbkdf2Sync(KEY_PASSWORD, 'saltysalt', 1003, 16, 'sha1');
const encrypt = (host, value) => { const c = createCipheriv('aes-128-cbc', aesKey, Buffer.alloc(16, 0x20)); return Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])), c.final()]); };
function makeChromeFolder(root, rows) {
  const dir = join(root, 'Default', 'Network'); mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  for (const r of rows) db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)').run(r.host, 'sid', '', encrypt(r.host, r.value), '/', 0, 0, 0, -1);
  db.close();
}

const program = chromePath();
describe('the live run on a made-up folder', { skip: program ? false : 'no Chrome for Testing or Chromium on this machine: the browser cases are skipped' }, () => {
  let tmp, servers = [], sites, root, state, factory, sitesFile;
  const VALUE2 = ['made', 'up', 'cookie', 'value', '2'].join('-');
  const site = (valueNeeded) => new Promise(ok => {
    const s = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      const inn = String(req.headers.cookie ?? '').includes(`sid=${valueNeeded}`);
      res.end(`<!doctype html><title>t</title><body style="font:20px sans-serif"><h1>Stand-in page</h1>${inn ? '<p id="mark">signed in as a made-up user</p>' : '<p>signed out</p>'}</body>`);
    });
    s.listen(0, '127.0.0.1', () => ok(s));
  });
  const quietSystem = { ps: async () => '', lsappinfo: async () => '', frontPid: async () => 4, windowCount: async () => 0, clientCommands: async () => ['node'], open: async target => { await fetch(target.startsWith('/') ? /fetch\("([^"]+)"/.exec(readFileSync(target, 'utf8'))[1] : target); } };
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'blc-'));
    const [a, b] = [await site(VALUE), await site(VALUE2)]; servers = [a, b];
    // site 1 is on 127.0.0.1, site 2 on localhost: a cookie of one host is not sent to the other
    sites = [{ name: 'Stand-in One', address: `http://127.0.0.1:${a.address().port}/`, signedInMark: '#mark' }, { name: 'Stand-in Two', address: `http://localhost:${b.address().port}/`, signedInMark: 'signed in as a made-up user' }];
    root = join(tmp, 'chrome'); state = join(tmp, 'state'); factory = join(tmp, 'factory'); sitesFile = join(tmp, 'sites.json');
    makeChromeFolder(root, [{ host: '127.0.0.1', value: VALUE }, { host: 'localhost', value: VALUE2 }]);
    mkdirSync(state); mkdirSync(factory);
    (await import('node:fs')).writeFileSync(sitesFile, JSON.stringify(sites));
  });
  after(() => { for (const s of servers) s.close(); rmSync(tmp, { recursive: true, force: true }); });

  test('imports the cookies, passes all 9 checks, and leaves no folder or process', async () => {
    const lines = [];
    const before = readdirSync(root, { recursive: true }).sort().join();
    const r = await browserCheckLive({ config: {}, sitesFile, stateDir: state, root, factoryDir: factory, program, system: quietSystem, keyProvider: async () => KEY_PASSWORD, log: l => lines.push(l), extraArgs: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
    assert.deepEqual(r.checks.filter(c => !c.ok), [], 'every check passes');
    assert.equal(exitCode(r), 0);
    const file = JSON.parse(readFileSync(join(state, 'browser-check.json'), 'utf8'));
    assert.equal(file.way, 'import'); assert.equal(file.checks.filter(c => c.ok).length, 9);
    assert.deepEqual(readdirSync(factory), [], 'the temporary folder is gone');
    assert.deepEqual(readdirSync(join(state, 'browser-check')).sort(), ['site-1.png', 'site-2.png']);
    assert.equal(readdirSync(root, { recursive: true }).sort().join(), before, 'his folder holds nothing new');
    const text = JSON.stringify(file) + lines.join('\n') + readFileSync(join(state, 'browser-imports.jsonl'), 'utf8');
    for (const secret of [VALUE, VALUE2, 'Stand-in One', 'Stand-in Two', '127.0.0.1', 'localhost']) assert.ok(!text.includes(secret), `no ${secret} in the file or the output`);
    assert.ok(lines.some(l => /keychain approval window/.test(l)));
  });

  test('a browser that does not start fails all 9 checks with the reason, and exits 1', async () => {
    const st = mkdtempSync(join(tmp, 's-'));
    const run = await runCheck({ sites, stateDir: st, root, factoryDir: factory, program, system: quietSystem, keyProvider: async () => KEY_PASSWORD, start: async () => { throw new Error('boom'); } });
    const out = finish(run, { at: 1, sites });
    assert.equal(out.result.checks.filter(c => !c.ok).length, 9);
    assert.match(out.result.checks[0].why, /the import failed: boom/);
    assert.match(out.result.checks[6].why, /the import failed: boom/);
    assert.equal(exitCode(out.result), 1);
    assert.deepEqual(readdirSync(factory), []);
  });

  test('a refused keychain fails every check and says so', async () => {
    const st = mkdtempSync(join(tmp, 's-'));
    const refuse = async () => { throw Object.assign(new Error('the keychain did not give the key'), { refused: true }); };
    const run = await runCheck({ sites, stateDir: st, root, factoryDir: factory, program, system: quietSystem, keyProvider: refuse, extraArgs: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });
    const out = finish(run, { at: 1, sites });
    assert.equal(out.result.checks.filter(c => c.ok).length, 0);
    assert.match(out.result.checks[0].why, /keychain approval was refused/);
    assert.equal(exitCode(out.result), 1);
    assert.deepEqual(readdirSync(factory), []);
    assert.ok(!existsSync(join(factory, 'x')));
  });
});
