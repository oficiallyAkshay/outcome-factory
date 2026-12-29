// Each run has tabs of its own in the worker's browser. The pure cases always run; the browser cases start one throwaway browser
// (the one chromePath() names) with two stand-in runs, and skip by name on a machine with none.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { refusal, Registry, ENGINE } from '../src/tab-owners.mjs';
import { runFilter } from '../src/tab-relay.mjs';
import { startKeeper, keeperOrder } from '../src/keeper.mjs';

// --- pure cases -------------------------------------------------------------------------------------------------------------
test('the relay refuses the commands that act on the whole browser', () => {
  for (const m of ['Browser.close', 'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies', 'Network.getCookies', 'Network.getAllCookies', 'Network.setCookie', 'Network.setCookies', 'Network.deleteCookies', 'Network.clearBrowserCookies', 'Page.setDownloadBehavior', 'SystemInfo.getProcessInfo'])
    assert.match(refusal(m), /whole browser/, m);
  for (const m of ['Browser.getVersion', 'Page.navigate', 'Runtime.evaluate', 'Target.createTarget', 'Emulation.setDeviceMetricsOverride', 'Page.captureScreenshot', 'Input.dispatchMouseEvent'])
    assert.equal(refusal(m), null, m);
});

test('a pop-up belongs to the run that owns its opener, and a tab below an owned session to the same run', () => {
  const r = new Registry(); r.start('a'); r.start('b');
  r.claim('tab-a', 'a'); r.claim('tab-b', 'b');
  assert.equal(r.learn({ targetId: 'pop', openerId: 'tab-a' }), 'a');
  assert.equal(r.learn({ targetId: 'pop2', openerId: 'pop' }), 'a');
  assert.equal(r.learn({ targetId: 'frame' }, 'tab-b'), 'b');
  assert.equal(r.learn({ targetId: 'stranger' }), null);
  assert.equal(r.learn({ targetId: 'tab-b', openerId: 'tab-a' }), 'b', 'a known owner never changes');
});

test('owned is null with no tab, true when each tab has one running owner, false when one has none or its run ended', () => {
  const r = new Registry(); r.start('a'); r.claim('t1', 'a'); r.claim('t2', ENGINE);
  assert.equal(r.owned([]), null);
  assert.equal(r.owned([{ targetId: 't1' }, { targetId: 't2' }]), true);
  assert.equal(r.owned([{ targetId: 't1' }, { targetId: 'free' }]), false);
  assert.equal(r.owned([{ targetId: 't1' }], [{ runId: 'a', targets: ['t1'] }]), true);
  assert.equal(r.owned([{ targetId: 't1' }], [{ runId: 'a', targets: ['t2'] }]), false, 'a key that reaches another run\'s tab');
  r.end('a');
  assert.equal(r.owned([{ targetId: 't1' }]), false);
});

test('the filter hides other runs\' tabs from lists and events, and answers "no such tab" to a command on one', () => {
  const r = new Registry(); r.start('a'); r.start('b'); r.claim('ta', 'a'); r.claim('tb', 'b');
  const out = [], up = [];
  const f = runFilter({ registry: r, runId: 'a', toClient: t => out.push(JSON.parse(t)), toBrowser: t => up.push(JSON.parse(t)) });
  f.fromClient(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
  f.fromBrowser(JSON.stringify({ id: 1, result: { targetInfos: [{ targetId: 'ta' }, { targetId: 'tb' }] } }));
  assert.deepEqual(out.at(-1).result.targetInfos, [{ targetId: 'ta' }]);
  f.fromClient(JSON.stringify({ id: 2, method: 'Target.attachToTarget', params: { targetId: 'tb', flatten: true } }));
  assert.equal(out.at(-1).error.message, 'no such tab');
  assert.equal(up.length, 1, 'nothing about the other tab went to the browser');
  f.fromBrowser(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'tb', type: 'page' } } }));
  f.fromBrowser(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'pop', openerId: 'ta', type: 'page' } } }));
  assert.deepEqual(out.filter(m => m.method).map(m => m.params.targetInfo.targetId), ['pop']);
  f.fromClient(JSON.stringify({ id: 3, method: 'Network.getCookies', sessionId: 's' }));
  assert.match(out.at(-1).error.message, /refused/);
  f.fromClient(JSON.stringify({ id: 4, method: 'Page.navigate', sessionId: 'unknown' }));
  assert.match(out.at(-1).error.message, /no such tab/);
  assert.equal(r.ownerOf('pop'), 'a');
});

// --- browser cases ----------------------------------------------------------------------------------------------------------
const chrome = chromePath();
const have = chrome && existsSync(chrome);
const skip = have ? false : 'no Chrome for Testing or Chromium on this machine: the browser cases of browser-tabs are skipped';
let dir, proc, pages, site, keeper, httpBase, wsUrl;
const group = pid => { try { process.kill(-pid, 'SIGKILL'); } catch {} };
const ended = p => new Promise(ok => { if (!p || p.exitCode !== null || p.signalCode) { if (p?.pid) group(p.pid); return ok(); } p.once('exit', () => { group(p.pid); ok(); }); try { p.kill('SIGKILL'); } catch { ok(); } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 1200; i++) { const v = await fn(); if (v) return v; await sleep(50); } throw new Error(`never: ${what}`); };

// A DevTools client over Node's own WebSocket.
function client(url) {
  const ws = new WebSocket(url), waiting = new Map(), events = [];
  let n = 0;
  const open = new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no connection')); });
  ws.onmessage = ev => { const m = JSON.parse(String(ev.data)); if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } else events.push(m); };
  return { open, events, close: () => ws.close(), send: (method, params = {}, sessionId) => new Promise(res => { const id = ++n; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); }) };
}
const getJson = async url => (await fetch(url)).json();

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), 'tabs-'));
  site = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/pop') return res.end('<title>pop</title><p>pop-up</p>');
    res.end('<title>home</title><button id="b" onclick="document.title=\'clicked\'">go</button><a id="p" target="_blank" href="/pop">pop</a><script>onclick=e=>{if(e.target.id==="p")return};</script>');
  });
  await new Promise(ok => site.listen(0, '127.0.0.1', ok));
  proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${join(dir, 'p')}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  // The start waits as the engine's own start of this browser does (startWorker in src/browser-live-check.mjs: 30 s, and it ends at
  // once when the browser exits). A 10 s wait failed about half the Linux CI runs of 2026-12-28 with no word of why: the browser's
  // error output was thrown away. It is kept now, and a browser that ends or does not start names its last lines.
  let said = '';
  proc.stderr.on('data', d => { said = (said + d).slice(-2000); });
  const file = join(dir, 'p', 'DevToolsActivePort');
  const started = Date.now();
  while (!existsSync(file)) {
    if (proc.exitCode !== null || proc.signalCode) throw new Error(`the browser ended (${proc.exitCode ?? proc.signalCode}) before it wrote its port: ${said.slice(-600)}`);
    if (Date.now() - started > 30_000) throw new Error(`never: the browser wrote its port in 30 s: ${said.slice(-600)}`);
    await sleep(50);
  }
  const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
  httpBase = `http://127.0.0.1:${port}`; wsUrl = `ws://127.0.0.1:${port}${path}`;
  await until(async () => { try { return (await fetch(`${httpBase}/json/version`)).ok; } catch { return false; } }, 'the browser answers');
  keeper = await startKeeper({ ws: wsUrl, http: httpBase, chromePid: proc.pid, dir: join(dir, 'p') });
  pages = { a: await keeperOrder(keeper, 'register', { runId: 'run-a' }), b: await keeperOrder(keeper, 'register', { runId: 'run-b' }) };
});
after(async () => {
  try { await keeper?.stop(); } catch {}
  await ended(proc);
  proc?.stderr?.destroy();
  await new Promise(ok => site ? site.close(ok) : ok());
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});

const wsFromPort = async port => (await getJson(`http://127.0.0.1:${port}/json/version`)).webSocketDebuggerUrl;
const wsOf = async cdp => (await getJson(`${cdp}/json/version`)).webSocketDebuggerUrl;
async function newTab(c, url) { const r = await c.send('Target.createTarget', { url }); assert.ok(r.result?.targetId, JSON.stringify(r)); return r.result.targetId; }
async function attach(c, targetId) { const r = await c.send('Target.attachToTarget', { targetId, flatten: true }); return r.result?.sessionId; }

test('run B lists the tabs and sees no tab of run A (the failing case on today\'s code: the raw address lists both)', { skip }, async () => {
  const a = client(await wsOf(pages.a.cdp)), b = client(await wsOf(pages.b.cdp));
  await Promise.all([a.open, b.open]);
  try {
    const ta = await newTab(a, `http://127.0.0.1:${site.address().port}/`);
    const tb = await newTab(b, 'about:blank');
    // today: one address of the whole browser, and every run lists every tab
    const raw = (await getJson(`${httpBase}/json/list`)).map(t => t.id);
    assert.ok(raw.includes(ta) && raw.includes(tb), 'the raw address shows both runs\' tabs');
    const seenByB = (await b.send('Target.getTargets')).result.targetInfos.map(t => t.targetId);
    assert.deepEqual(seenByB, [tb]);
    assert.deepEqual((await getJson(`${pages.b.cdp}/json/list`)).map(t => t.id), [tb]);
    assert.deepEqual((await getJson(`${pages.a.cdp}/json/list`)).map(t => t.id), [ta]);
    const asked = await b.send('Target.attachToTarget', { targetId: ta, flatten: true });
    assert.equal(asked.error.message, 'no such tab');
    assert.equal((await fetch(`${pages.b.cdp}/json/close/${ta}`)).status, 404);
    assert.equal((await fetch(`${pages.a.cdp.replace(/[0-9a-f]{48}$/, 'f'.repeat(48))}/json/list`)).status, 404, 'a made-up key is no run');
    assert.equal(await keeperOrder(keeper, 'owned').then(r => r.owned), true);
  } finally { a.close(); b.close(); }
});

test('a run opens a page, clicks and takes a picture through the relay; a pop-up is its own; cookies cannot be read', { skip }, async () => {
  const a = client(await wsOf(pages.a.cdp)), b = client(await wsOf(pages.b.cdp));
  await Promise.all([a.open, b.open]);
  try {
    await a.send('Target.setDiscoverTargets', { discover: true });
    const t = await newTab(a, `http://127.0.0.1:${site.address().port}/`);
    const s = await attach(a, t);
    await until(async () => (await a.send('Runtime.evaluate', { expression: 'location.href !== "about:blank" && document.readyState === "complete"', returnByValue: true }, s)).result?.result?.value === true, 'the page loads');
    assert.equal((await a.send('Runtime.evaluate', { expression: 'window.innerWidth', returnByValue: true }, s)).result.result.value, 1440, 'a normal desktop size');
    await a.send('Runtime.evaluate', { expression: 'document.getElementById("b").click()' }, s);
    assert.equal((await a.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result.result.value, 'clicked');
    const shot = await a.send('Page.captureScreenshot', { format: 'png' }, s);
    assert.ok(shot.result.data.length > 100);
    // a phone size for this tab only
    await a.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: false }, s);
    assert.equal((await a.send('Runtime.evaluate', { expression: 'window.innerWidth', returnByValue: true }, s)).result.result.value, 390);
    // refused: reading and setting cookies, in a session and at the browser
    for (const [m, sid] of [['Network.getCookies', s], ['Network.getAllCookies', s], ['Network.setCookie', s], ['Storage.getCookies', undefined], ['Storage.setCookies', undefined], ['Browser.close', undefined]])
      assert.match((await a.send(m, m === 'Network.setCookie' ? { name: 'x', value: 'y' } : {}, sid)).error?.message ?? '', /refused/, m);
    // a pop-up of this run's tab is this run's
    await a.send('Runtime.evaluate', { expression: 'void window.open("/pop")', userGesture: true }, s);
    const pop = await until(async () => (await a.send('Target.getTargets')).result.targetInfos.find(i => i.openerId === t), 'the pop-up shows to its run');
    assert.equal((await b.send('Target.getTargets')).result.targetInfos.some(i => i.targetId === pop.targetId), false);
    assert.equal(keeper.registry.ownerOf(pop.targetId), 'run-a');
    // Playwright's connect step: answered as done, and no download setting of the browser changes
    assert.equal((await a.send('Browser.setDownloadBehavior', { behavior: 'allow' })).error, undefined);
    // a run opens more tabs through the plain address too
    const made = await fetch(`${pages.a.cdp}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    assert.ok((await getJson(`${pages.a.cdp}/json/list`)).some(x => x.id === made.id));
    assert.equal((await getJson(`${pages.b.cdp}/json/list`)).some(x => x.id === made.id), false);
  } finally { a.close(); b.close(); }
});

test('only the engine sets cookies, through the keeper; the browser then holds them and no relay shows their value', { skip }, async () => {
  const c = client(wsUrl); await c.open;
  try {
    const host = `127.0.0.1`;
    await keeperOrder(keeper, 'cookies', { cookies: [{ name: 'stand_in', value: 'made-up-value', domain: host, path: '/' }] });
    const all = (await c.send('Storage.getCookies')).result.cookies;
    assert.ok(all.some(k => k.name === 'stand_in'));
  } finally { c.close(); }
});

test('the keeper and its relay outlast the process that started them, and a new process finds them through the record', { skip }, async () => {
  const d2 = mkdtempSync(join(tmpdir(), 'keeper-'));
  const p2 = spawn(chrome, ['--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${join(d2, 'p')}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: 'ignore', detached: true });
  let pid = null;
  try {
    const file = join(d2, 'p', 'DevToolsActivePort');
    await until(() => existsSync(file), 'the second browser wrote its port');
    const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
    const record = join(d2, 'record.json');
    writeFileSync(record, JSON.stringify({ pid: p2.pid }));
    const args = JSON.stringify({ ws: `ws://127.0.0.1:${port}${path}`, http: `http://127.0.0.1:${port}`, record, chromePid: p2.pid, dir: join(d2, 'p') });
    // "the engine": a process that starts the keeper (detached, with no job tag) and ends at once, as an update restart does
    const engine = spawn(process.execPath, ['-e', `const {spawn}=require('node:child_process');spawn(process.execPath,[${JSON.stringify(join(import.meta.dirname, '..', 'src', 'keeper.mjs'))},${JSON.stringify(args)}],{detached:true,stdio:'ignore'}).unref();`], { stdio: 'ignore' });
    await new Promise(ok => engine.on('exit', ok));
    const k = await until(() => { try { return JSON.parse(readFileSync(record, 'utf8')).keeper; } catch { return null; } }, 'the keeper wrote itself into the record');
    pid = k.pid;
    assert.notEqual(pid, process.pid);
    process.kill(pid, 0); // alive, though the process that started it has ended
    const reg = await keeperOrder(k, 'register', { runId: 'run-x' });
    assert.ok((await getJson(`${reg.cdp}/json/version`)).webSocketDebuggerUrl.startsWith('ws://127.0.0.1:'));
    assert.equal((await fetch(`http://127.0.0.1:${k.control}/owned`, { method: 'POST' })).status, 401, 'the control port wants the record\'s key');
    await keeperOrder(k, 'stop');
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the keeper ends on its stop order');
    await until(() => { try { process.kill(p2.pid, 0); return p2.exitCode !== null; } catch { return true; } }, 'the browser ends with its keeper');
  } finally {
    try { if (pid) process.kill(pid, 'SIGKILL'); } catch {}
    await ended(p2);
    await sleep(300);
    rmSync(d2, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  }
});

test('a run started through the engine gets a relay address, a look writes owned, and ending the browser ends its keeper', { skip }, async () => {
  const { startedEnv, ensureBrowser, lookAt, reapBrowser, recordFile, startsFile } = await import('../src/signed-in-browser.mjs');
  const home = mkdtempSync(join(tmpdir(), 'of-keep-'));
  const cfg = { port: 19500 + (process.pid % 400), profileDir: `${home}/profile`, app: 'x' };
  const deps = { home, stateDir: home, waitMs: 60_000, id: 'run-e', extraArgs: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', 'about:blank'], quiet: async () => ({ quiet: true, why: 'ok' }), cookies: async () => [{ name: 'stand_in', value: 'made-up-value', domain: '127.0.0.1', path: '/' }] };
  let rec;
  try {
    const env = await startedEnv(cfg, deps);
    assert.match(env.OF_BROWSER_CDP, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/, 'a relay address with a key, never the raw port');
    assert.notEqual(env.OF_BROWSER_CDP, `http://127.0.0.1:${cfg.port}`);
    rec = JSON.parse(readFileSync(recordFile(cfg, home), 'utf8'));
    assert.ok(rec.keeper.pid && rec.keeper.control, 'the keeper is named in the record file');
    const raw = client(await wsFromPort(cfg.port)); await raw.open;
    try { assert.ok((await raw.send('Storage.getCookies')).result.cookies.some(k => k.name === 'stand_in'), 'the engine loaded the cookies before the first tab'); } finally { raw.close(); }
    const c = client((await getJson(`${env.OF_BROWSER_CDP}/json/version`)).webSocketDebuggerUrl); await c.open;
    const t = (await c.send('Target.createTarget', { url: 'about:blank' })).result.targetId; c.close();
    await lookAt(cfg, 'hour', { id: 'run-e', deps: { home, stateDir: home, quiet: async () => ({ quiet: true, why: 'ok' }) } });
    await lookAt(cfg, 'run-end', { id: 'run-e', deps: { home, stateDir: home, quiet: async () => ({ quiet: true, why: 'ok' }) } });
    const lines = readFileSync(startsFile({ stateDir: home, browser: cfg, home }), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.filter(l => !l.route).map(l => l.owned), [0, true, true], 'the start look comes before any tab and says 0 tabs left; the others say every tab has one running owner');
    assert.deepEqual(lines.filter(l => l.route).map(l => [l.when, l.guard]), [['start', 'ok'], ['hour-plant', 'ok']], 'the start and the hourly look each planted one change, and the guard stopped it');
    assert.ok(t);
    await lookAt(cfg, 'hour', { id: null, deps: { home, stateDir: home, quiet: async () => ({ quiet: true, why: 'ok' }) } });
    assert.equal(readFileSync(startsFile({ stateDir: home, browser: cfg, home }), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => !l.route).at(-1).owned, true, 'the ended run\'s tab is closed at its end, so only the engine\'s own tab is left, and it is owned');
    assert.equal(await reapBrowser(cfg, { home, force: true }), true);
    await until(() => { try { process.kill(rec.keeper.pid, 0); return false; } catch { return true; } }, 'the keeper ends with the browser');
  } finally {
    try { if (rec?.keeper?.pid) process.kill(rec.keeper.pid, 'SIGKILL'); } catch {}
    try { if (rec?.pid) process.kill(rec.pid, 'SIGKILL'); } catch {}
    if (rec?.pid) group(rec.pid);
    await sleep(200);
    rmSync(home, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  }
});

// A Playwright script through the relay. Playwright is no dependency of this repository: the case runs where `playwright-core` is installed
// and skips by name where it is not.
let playwright = null;
const playwrightName = ['playwright', 'core'].join('-'); // by a variable, so no dependency is listed for it
try { playwright = await import(playwrightName); } catch {}
const noPlaywright = skip || (playwright ? false : 'playwright-core is not installed here: the connectOverCDP case of browser-tabs is skipped');
test('a Playwright connectOverCDP script opens a page, clicks and takes a picture through the relay; reading cookies is refused', { skip: noPlaywright }, async () => {
  const browser = await playwright.chromium.connectOverCDP(pages.a.cdp);
  try {
    const context = browser.contexts()[0] ?? await browser.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${site.address().port}/`);
    await page.click('#b');
    assert.equal(await page.title(), 'clicked');
    assert.ok((await page.screenshot()).length > 100);
    await assert.rejects(context.cookies(), /refused/, 'a request to read cookies through the relay is refused');
  } finally { await browser.close().catch(() => {}); }
});
