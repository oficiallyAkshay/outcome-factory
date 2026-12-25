import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { chromePath } from '../scripts/chrome.mjs';
import {
  CHECKS, chooseWay, buildResult, exitCode, writeResult, parseLsappinfo, parseFrontPid, parseLsof, classifyClient,
  findOwnerChrome, descendants, cloneEntries, parseSites, siteCheck, runLive,
} from '../src/browser-live-check.mjs';

const allOk = () => CHECKS.map(name => ({ name, ok: true, why: 'fine' }));
const oneFailed = () => CHECKS.map((name, i) => ({ name, ok: i !== 4, why: i === 4 ? 'a link reached the hidden Chrome' : 'fine' }));
const way = (name, checks) => ({ way: name, checks });

test('a way with one failed check is not chosen, and the command exits 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blc-'));
  try {
    const r = await runLive({ stateDir: dir, sites: [], now: () => 1000 }, { ownerPid: async () => 1, runWay: async w => way(w, oneFailed()) });
    assert.equal(exitCode(r), 1);
    assert.equal(r.checks.length, 9);
    assert.equal(r.way, 'C'); // none passed: the last way tried
    assert.deepEqual(r.tried.map(t => t.way), ['A', 'B']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'browser-check.json'), 'utf8')).way, 'C');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the first way that passes all 9 is chosen and the rest are not tried', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blc-'));
  try {
    const seen = [];
    const r = await runLive({ stateDir: dir, sites: [], now: () => 5 }, { ownerPid: async () => 1, runWay: async w => { seen.push(w); return way(w, w === 'A' ? oneFailed() : allOk()); } });
    assert.deepEqual(seen, ['A', 'B']);
    assert.equal(r.way, 'B'); assert.equal(exitCode(r), 0);
    assert.deepEqual(r.tried.map(t => t.way), ['A']);
    assert.deepEqual(Object.keys(r), ['at', 'way', 'checks', 'tried']);
    assert.deepEqual(Object.keys(r.checks[0]), ['name', 'ok', 'why']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checks that wait for the owner to close Chrome end the run as waiting, and a rerun fills them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blc-'));
  try {
    const waiting = () => CHECKS.map(name => ({ name, ok: name === 'link-closed' || name === 'dock-click' ? null : true, why: 'x' }));
    let open = true;
    const calls = [];
    const deps = { ownerPid: async () => (open ? 1 : null), runWay: async (w, _c, only) => { calls.push([w, only ?? null]); return way(w, only ? only.map(name => ({ name, ok: true, why: 'closed' })) : waiting()); } };
    const r1 = await runLive({ stateDir: dir, sites: [], now: () => 1 }, deps);
    assert.equal(exitCode(r1), 2); assert.deepEqual(calls, [['A', null]]);
    const same = await runLive({ stateDir: dir, sites: [], now: () => 2 }, deps); // still open: no second try
    assert.equal(exitCode(same), 2); assert.equal(calls.length, 1);
    open = false;
    const r3 = await runLive({ stateDir: dir, sites: [], now: () => 3 }, deps);
    assert.deepEqual(calls[1], ['A', ['link-closed', 'dock-click']]);
    assert.equal(exitCode(r3), 0); assert.equal(r3.checks.length, 9);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a wait that lasts past 24 hours asks the owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blc-'));
  try {
    const waiting = () => CHECKS.map(name => ({ name, ok: name === 'link-closed' ? null : true, why: 'x' }));
    const deps = { ownerPid: async () => 1, runWay: async w => way(w, waiting()) };
    await runLive({ stateDir: dir, sites: [], now: () => 0 }, deps);
    const late = await runLive({ stateDir: dir, sites: [], now: () => 25 * 3600_000 }, deps);
    assert.equal(exitCode(late), 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('buildResult and chooseWay keep only the chosen way in checks', () => {
  const t = [way('A', oneFailed()), way('B', allOk())];
  const c = chooseWay(t);
  assert.equal(c.way, 'B');
  const r = buildResult(t, 7);
  assert.equal(r.at, new Date(7).toISOString());
  assert.equal(r.tried.length, 1);
  assert.equal(chooseWay([]).way, null);
  assert.equal(exitCode(buildResult([], 1)), 1);
});

test('writeResult writes the file beside the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blc-'));
  try { const p = writeResult(dir, { a: 1 }); assert.equal(p, join(dir, 'browser-check.json')); assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { a: 1 }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reads lsappinfo texts: the list, and the front app', () => {
  const list = ` 1) "Example" ASN:0x0-0x1:\n    bundleID="com.example.app"\n    pid = 466 token=[sess=1 pid=466 uid:0] type="UIElement" flavor=3\n 2) "Other" ASN:0x0-0x2: \n    bundleID=[ NULL ] \n    pid = 77 type="Foreground" flavor=3\n`;
  assert.deepEqual(parseLsappinfo(list), [{ name: 'Example', pid: 466, type: 'UIElement' }, { name: 'Other', pid: 77, type: 'Foreground' }]);
  assert.equal(parseFrontPid('"pid"=1282\n'), 1282);
  assert.equal(parseFrontPid('nothing'), null);
});

test('reads lsof and ps texts and tells the hidden Chrome from the owner’s', () => {
  assert.deepEqual(parseLsof('p10\ncnode\np20\ncGoogle Chrome H\n'), [{ pid: 10, command: 'node' }, { pid: 20, command: 'Google Chrome H' }]);
  const marks = { hidden: ['/f/live-check-1'], owner: ['/Applications/Google Chrome.app/'] };
  assert.equal(classifyClient('/Applications/Google Chrome.app/x --type=utility', marks), 'owner');
  assert.equal(classifyClient('/Applications/Google Chrome.app/x --user-data-dir=/f/live-check-1/clone', marks), 'hidden');
  assert.equal(classifyClient('/f/live-check-1/app/Google Chrome.app/y', marks), 'hidden');
  assert.equal(classifyClient('/usr/bin/curl', marks), 'other');
  const ps = ' 5 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n 6 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=/x\n 7 /Applications/Google Chrome.app/Contents/Frameworks/H --type=gpu\n 8 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/f/live-check-1/clone\n';
  assert.equal(findOwnerChrome(ps, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['/f/live-check-1']), 5);
  assert.equal(findOwnerChrome('', '/x', []), null);
});

test('descendants lists a process and everything below it', () => {
  assert.deepEqual(descendants(' 2 1\n 3 2\n 4 3\n 5 9\n', 2), [2, 3, 4]);
});

test('the copy takes Local State and the named profile, and leaves out caches, extensions, tabs, history and downloads', () => {
  const names = ['Cookies', 'Network', 'Local Storage', 'IndexedDB', 'Login Data', 'Preferences', 'Cache', 'Code Cache', 'GPUCache', 'Extensions', 'Sessions', 'History', 'History-journal', 'Downloads', 'Service Worker'];
  const e = cloneEntries(names, 'Default');
  assert.deepEqual(e.top, ['Local State', 'Default']);
  assert.deepEqual(e.keep, ['Cookies', 'Network', 'Local Storage', 'IndexedDB', 'Login Data', 'Preferences']);
  for (const l of ['Cache', 'Code Cache', 'GPUCache', 'Extensions', 'Sessions', 'History', 'Downloads']) assert.ok(e.left.includes(l), l);
});

test('the sites file holds name, address and signedInMark for two sites', () => {
  const ok = [{ name: 'a', address: 'http://127.0.0.1:1/', signedInMark: 'x' }, { name: 'b', address: 'http://127.0.0.1:2/', signedInMark: 'y' }];
  assert.deepEqual(parseSites(JSON.stringify(ok)), ok);
  assert.throws(() => parseSites(JSON.stringify([ok[0]])), /two sites/);
  assert.throws(() => parseSites(JSON.stringify([ok[0], { name: 'b' }])), /address/);
  assert.throws(() => parseSites('{'), /not JSON/);
});

test('siteCheck passes on a page with the mark and fails on one without it (injected page reader)', async () => {
  const read = html => async () => html;
  const site = { name: 's', address: 'http://127.0.0.1:9/', signedInMark: 'Sign out' };
  assert.equal((await siteCheck(site, read('<a>Sign out</a>'))).ok, true);
  const bad = await siteCheck(site, read('<a>Sign in</a>'));
  assert.equal(bad.ok, false); assert.match(bad.why, /mark/);
  assert.equal((await siteCheck(site, async () => { throw new Error('boom'); })).ok, false);
});

// --- one browser, for the cases that need a real page (Chrome for Testing; skipped by name where there is none) ---
const chrome = chromePath();
const dirs = [], procs = [], servers = [];
after(async () => {
  for (const p of procs) { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
  for (const s of servers) await new Promise(r => s.close(r));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('siteCheck reads a real page in a real browser', { skip: chrome ? false : 'no Chrome for Testing on this machine: the browser cases are skipped' }, async () => {
  const { readPageViaBrowser } = await import('../src/browser-live-check.mjs');
  const profile = mkdtempSync(join(tmpdir(), 'blc-prof-')); dirs.push(profile);
  const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/in' ? '<p id=m>Sign out</p>' : '<p>Sign in</p>'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(chrome, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', '--no-sandbox'], { stdio: 'ignore' });
  procs.push(child);
  const port = await new Promise((ok, fail) => {
    const t = setInterval(() => { try { const [p] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); clearInterval(t); ok(Number(p)); } catch {} }, 50);
    child.on('exit', () => { clearInterval(t); fail(new Error('the browser ended before it answered')); });
  });
  const reader = readPageViaBrowser(`http://127.0.0.1:${port}`);
  assert.equal((await siteCheck({ name: 'in', address: `${base}/in`, signedInMark: 'Sign out' }, reader)).ok, true);
  assert.equal((await siteCheck({ name: 'out', address: `${base}/out`, signedInMark: 'Sign out' }, reader)).ok, false);
});

test('no process holds the temporary folder and the folder is gone', { skip: chrome ? false : 'no Chrome for Testing on this machine: the browser cases are skipped' }, async () => {
  const [profile] = dirs;
  for (const p of procs) { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
  await new Promise(r => { const t = setInterval(() => { if (spawnSync('lsof', ['+D', profile]).stdout.length === 0) { clearInterval(t); r(); } }, 100); });
  rmSync(profile, { recursive: true, force: true });
  assert.equal(existsSync(profile), false);
  assert.equal(spawnSync('pgrep', ['-f', profile]).stdout.length, 0);
});
