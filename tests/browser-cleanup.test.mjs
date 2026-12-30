// A run's tabs and downloads are cleaned when it ends. The pure cases always run; the browser cases start one throwaway browser (the one
// chromePath() names) for all of them and skip by name on a machine with none.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { startKeeper, keeperOrder } from '../src/keeper.mjs';
import { removeInside, openedOf, writeRunLines, writeMarker, startSweep, cleanRun, watchAnswer, runsFile, markerFile } from '../src/browser-cleanup.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'cleanup-'));
const rows = f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));

// --- pure cases -------------------------------------------------------------------------------------------------------------
test('a delete stays inside the browser folder and never follows a link', () => {
  const root = tmp(), outside = tmp();
  try {
    mkdirSync(join(root, 'downloads', 'r1'), { recursive: true }); writeFileSync(join(root, 'downloads', 'r1', 'f'), 'x');
    writeFileSync(join(outside, 'keep'), 'x');
    symlinkSync(outside, join(root, 'downloads', 'link'));
    assert.equal(removeInside(root, join(outside, 'keep')), false, 'a path outside is refused');
    assert.ok(existsSync(join(outside, 'keep')));
    assert.equal(removeInside(root, join(root, 'downloads', 'link', 'keep')), false, 'a path through a link is refused');
    assert.ok(existsSync(join(outside, 'keep')));
    assert.equal(removeInside(root, root), false, 'the folder itself is refused');
    assert.equal(removeInside(root, join(root, 'downloads', 'r1')), true);
    assert.ok(!existsSync(join(root, 'downloads', 'r1')));
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('opened is null with no agent or no request, false with no mark, true with the mark', () => {
  const hosts = ['app.example.com'];
  assert.equal(openedOf({ started: false, hosts, urls: ['https://app.example.com/home'] }), null);
  assert.equal(openedOf({ started: true, hosts, urls: ['https://other.example.com/'] }), null);
  assert.equal(openedOf({ started: true, hosts, urls: ['https://app.example.com/login?next=/'] }), false);
  assert.equal(openedOf({ started: true, hosts, urls: ['https://app.example.com/login', 'https://app.example.com/board'] }), true);
});

test('one line for each app, the newest 5,000 lines stay', () => {
  const d = tmp(), f = join(d, 'browser-runs.jsonl');
  try {
    const hostsOf = n => [`${n}.example.com`];
    const lines = writeRunLines(f, { run: 'r1', ticket: 'T-1', apps: ['one', 'two'], hostsOf, started: true, urls: ['https://one.example.com/home'], tabsLeft: 0, filesLeft: 0, end: 'end' }, { now: () => 7 });
    assert.deepEqual(rows(f), lines);
    assert.deepEqual(Object.keys(lines[0]), ['at', 'run', 'ticket', 'app', 'opened', 'asked', 'tabsLeft', 'filesLeft', 'end']);
    assert.deepEqual(lines.map(l => [l.app, l.opened, l.asked]), [['one', true, false], ['two', null, false]]);
    for (let i = 0; i < 4; i++) writeRunLines(f, { run: `r${i + 2}`, apps: ['one'], hostsOf, started: true, urls: [], tabsLeft: 0, filesLeft: 0, end: 'end' }, { keep: 3 });
    assert.deepEqual(rows(f).map(l => l.run), ['r3', 'r4', 'r5']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the next engine start finishes a killed run: its tabs close, its folder and its line are written, a running run keeps its own', async () => {
  const d = tmp(), state = tmp();
  try {
    writeMarker(d, { run: 'dead', ticket: 'T-1', apps: ['one'], started: true });
    writeMarker(d, { run: 'live', ticket: 'T-2', apps: ['one'], started: true });
    for (const r of ['dead', 'live', 'old']) { mkdirSync(join(d, 'downloads', r), { recursive: true }); writeFileSync(join(d, 'downloads', r, 'f'), 'x'); }
    mkdirSync(join(d, 'tmp', 'of-cookies-abc'), { recursive: true });
    const asked = [];
    const done = await startSweep({ browserDir: d, stateDir: state, running: new Set(['live']), order: async (n, b) => { asked.push([n, b.runId]); return { tabsLeft: 0, urls: [] }; }, now: () => 5, tmpRoot: join(d, 'tmp'), hostsOfApp: () => () => ['one.example.com'] });
    assert.deepEqual(done, ['dead']);
    assert.deepEqual(asked, [['end', 'dead']]);
    assert.deepEqual(readdirSync(join(d, 'downloads')), ['live'], 'the downloads of runs that are not running are gone');
    assert.ok(!existsSync(join(d, 'tmp', 'of-cookies-abc')), 'a leftover cookie copy is gone');
    assert.ok(existsSync(markerFile(d, 'live')) && !existsSync(markerFile(d, 'dead')));
    const [line] = rows(runsFile(state));
    assert.deepEqual([line.run, line.ticket, line.app, line.end, line.tabsLeft, line.filesLeft], ['dead', 'T-1', 'one', 'crash', 0, 0]);
  } finally { rmSync(d, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('a keeper that cannot be asked writes no line and keeps the marker; a later measured sweep writes one', async () => {
  const d = tmp(), state = tmp();
  try {
    mkdirSync(join(d, 'downloads', 'r1'), { recursive: true }); writeFileSync(join(d, 'downloads', 'r1', 'f'), 'x');
    writeMarker(d, { run: 'r1', ticket: 'T-1', apps: ['one'] });
    let asked = 0;
    const lines = await cleanRun({ browserDir: d, stateDir: state, run: 'r1', apps: ['one'], hostsOf: () => [], end: 'end', waitMs: 1, order: async () => { asked++; throw new Error('no keeper'); } });
    assert.deepEqual(lines, []);
    assert.ok(asked > 1, 'the end order is retried');
    assert.ok(!existsSync(runsFile(state)), 'no record is written');
    assert.ok(existsSync(markerFile(d, 'r1')), 'the marker stays');
    assert.equal(readdirSync(join(d, 'downloads')).length, 0, 'the files still go');
    const done = await startSweep({ browserDir: d, stateDir: state, running: new Set(), order: async () => ({ tabsLeft: 0, urls: [] }), now: () => 5, hostsOfApp: () => () => [] });
    assert.deepEqual(done, ['r1']);
    const all = rows(runsFile(state));
    assert.equal(all.length, 1);
    assert.deepEqual([all[0].run, all[0].tabsLeft, all[0].end], ['r1', 0, 'crash']);
    assert.ok(!existsSync(markerFile(d, 'r1')));
  } finally { rmSync(d, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});

test('a browser that does not answer for 60 seconds is called frozen, and one answer clears it', async () => {
  let t = 1000; const state = {};
  const no = () => Promise.reject(new Error('no'));
  assert.equal(await watchAnswer(state, { ask: no, now: () => t }), 'wait');
  t += 59_000; assert.equal(await watchAnswer(state, { ask: no, now: () => t }), 'wait');
  t += 1000; assert.equal(await watchAnswer(state, { ask: no, now: () => t }), 'frozen');
  assert.equal(await watchAnswer(state, { ask: async () => {}, now: () => t }), 'ok');
  t += 30_000; assert.equal(await watchAnswer(state, { ask: no, now: () => t }), 'wait');
});

// --- browser cases (one browser for all) ---------------------------------------------------------------------------------------
const chrome = chromePath();
const skip = chrome && existsSync(chrome) ? false : 'no Chrome for Testing or Chromium on this machine: the browser cases of browser-cleanup are skipped';
let dir, proc, site, keeper, httpBase, regs;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 1200; i++) { const v = await fn(); if (v) return v; await sleep(50); } throw new Error(`never: ${what}`); };
const group = pid => { try { process.kill(-pid, 'SIGKILL'); } catch {} };
const ended = p => new Promise(ok => { if (!p || p.exitCode !== null || p.signalCode) { if (p?.pid) group(p.pid); return ok(); } p.once('exit', () => { group(p.pid); ok(); }); try { p.kill('SIGKILL'); } catch { ok(); } });
const getJson = async url => (await fetch(url)).json();
const pagesOf = async () => (await getJson(`${httpBase}/json/list`)).filter(t => t.type === 'page');
function client(url) {
  const ws = new WebSocket(url), waiting = new Map(); let n = 0;
  const open = new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no connection')); });
  ws.onmessage = ev => { const m = JSON.parse(String(ev.data)); if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
  return { open, close: () => ws.close(), send: (method, params = {}, sessionId) => new Promise(res => { const id = ++n; waiting.set(id, res); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); }) };
}
const wsOf = async cdp => (await getJson(`${cdp}/json/version`)).webSocketDebuggerUrl;
// A run's tab: opened through its relay, with a page that has a pop-up link, a download link and a page that asks "leave this page?".
async function openTab(reg, path = '/') {
  const c = client(await wsOf(reg.cdp)); await c.open;
  const { result } = await c.send('Target.createTarget', { url: `http://127.0.0.1:${site.address().port}${path}` });
  const { result: att } = await c.send('Target.attachToTarget', { targetId: result.targetId, flatten: true });
  await until(async () => (await c.send('Runtime.evaluate', { expression: 'location.href !== "about:blank" && document.readyState === "complete"', returnByValue: true }, att.sessionId)).result?.result?.value === true, 'the page loads');
  return { c, targetId: result.targetId, sessionId: att.sessionId, eval: expression => c.send('Runtime.evaluate', { expression, userGesture: true }, att.sessionId) };
}

before(async () => {
  if (skip) return;
  dir = tmp();
  site = createServer((req, res) => {
    if (req.url === '/f') { res.setHeader('content-disposition', 'attachment; filename="report.txt"'); return res.end('made-up file'); }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/pop') return res.end('<title>pop</title>');
    setTimeout(() => res.end('<title>home</title><a id="p" href="/pop" target="_blank">pop</a><a id="d" href="/f" download>d</a><script>onbeforeunload=e=>{e.preventDefault();e.returnValue="x"}</script>'), 200); // late on purpose: a new tab first holds an empty page that also reads as complete
  });
  await new Promise(ok => site.listen(0, '127.0.0.1', ok));
  proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${join(dir, 'p')}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', 'about:blank'], { stdio: 'ignore', detached: true });
  const file = join(dir, 'p', 'DevToolsActivePort');
  await until(() => existsSync(file), 'the browser wrote its port');
  const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
  httpBase = `http://127.0.0.1:${port}`;
  await until(async () => { try { return (await fetch(`${httpBase}/json/version`)).ok; } catch { return false; } }, 'the browser answers');
  keeper = await startKeeper({ ws: `ws://127.0.0.1:${port}${path}`, http: httpBase, chromePid: proc.pid, dir: join(dir, 'p'), downloads: join(dir, 'downloads') });
  regs = {};
  for (const r of ['end', 'stop', 'crash', 'other']) regs[r] = await keeperOrder(keeper, 'register', { runId: `run-${r}` });
});
after(async () => {
  try { await keeper?.stop(); } catch {}
  await ended(proc);
  await new Promise(ok => site ? site.close(ok) : ok());
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});

test('a run that ends has no tab left, pop-up and page that asks to stay included, and another run keeps its own', { skip }, async () => {
  const mine = await openTab(regs.end), other = await openTab(regs.other);
  try {
    // A Chrome that has just started can lose the first click (measured on GitHub's Mac: no pop-up in 6 seconds, the second click opened one at once).
    let last = 0;
    await until(async () => { if (keeper.registry.mineOf('run-end').length >= 2) return true; if (Date.now() - last > 2000) { last = Date.now(); await mine.eval('document.getElementById("p").click()'); } return false; }, 'the pop-up opens as the run\'s');
    // The registry counts the pop-up as soon as its tab exists; its address shows in the list a moment later (a slow runner read it still blank).
    await until(async () => (await pagesOf()).some(t => t.url.endsWith('/pop')), 'the browser lists the pop-up');
    const out = await keeperOrder(keeper, 'end', { runId: 'run-end' });
    assert.equal(out.tabsLeft, 0);
    await until(async () => !(await pagesOf()).some(t => keeper.registry.ownerOf(t.id) === 'run-end'), 'its tabs close');
    assert.ok((await pagesOf()).some(t => t.id === other.targetId), 'the other run keeps its tab');
    assert.deepEqual(keeper.registry.mineOf('run-end'), []);
  } finally { mine.c.close(); other.c.close(); }
});

test('a download of a tab goes to its run\'s folder, and the end deletes the folder', { skip }, async () => {
  const t = await openTab(regs.stop);
  try {
    await t.eval('document.getElementById("d").click()');
    const f = join(dir, 'downloads', 'run-stop', 'report.txt');
    await until(() => existsSync(f), 'the file lands in the run\'s folder');
    assert.equal(readFileSync(f, 'utf8'), 'made-up file');
    const out = await keeperOrder(keeper, 'end', { runId: 'run-stop' });
    assert.equal(out.filesLeft, 0);
    assert.ok(!existsSync(join(dir, 'downloads', 'run-stop')));
  } finally { t.c.close(); }
});

test('a run killed in the middle leaves its pop-up open until the next start finishes the clean-up (the first failing case on today\'s code)', { skip }, async () => {
  const script = `const ws=new WebSocket(process.argv[1]);let n=0;const w={};ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w[m.id])w[m.id](m)};
const send=(method,params,sessionId)=>new Promise(r=>{const id=++n;w[id]=r;ws.send(JSON.stringify({id,method,params,...(sessionId&&{sessionId})}))});
ws.onopen=async()=>{const {result}=await send('Target.createTarget',{url:process.argv[2]});const a=await send('Target.attachToTarget',{targetId:result.targetId,flatten:true});
for(let i=0;i<400;i++){const v=await send('Runtime.evaluate',{expression:'!!document.getElementById("p")',returnByValue:true},a.result.sessionId);if(v.result?.result?.value)break;await new Promise(r=>setTimeout(r,50))}await send('Runtime.evaluate',{expression:'document.getElementById("p").click()',userGesture:true},a.result.sessionId);console.log('ready');setInterval(()=>{},1000)}`;
  const child = spawn(process.execPath, ['-e', script, await wsOf(regs.crash.cdp), `http://127.0.0.1:${site.address().port}/`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const state = tmp();
  try {
    await new Promise(ok => child.stdout.once('data', ok));
    await until(() => keeper.registry.mineOf('run-crash').length === 2, 'the run has a tab and a pop-up');
    writeMarker(dir, { run: 'run-crash', ticket: 'T-9', apps: ['one'], started: true });
    child.kill('SIGKILL');
    await new Promise(ok => child.once('exit', ok));
    assert.equal(keeper.registry.mineOf('run-crash').length, 2, 'the pop-up is still open: today nothing closes a killed run\'s tabs');
    const done = await startSweep({ browserDir: dir, stateDir: state, running: new Set(['run-other']), order: (n, b) => keeperOrder(keeper, n, b), hostsOfApp: () => () => ['127.0.0.1'] });
    assert.deepEqual(done, ['run-crash']);
    assert.deepEqual(keeper.registry.mineOf('run-crash'), []);
    const [line] = rows(runsFile(state));
    assert.deepEqual([line.run, line.app, line.opened, line.tabsLeft, line.filesLeft, line.end], ['run-crash', 'one', true, 0, 0, 'crash']);
  } finally { try { child.kill('SIGKILL'); } catch {} rmSync(state, { recursive: true, force: true }); }
});

test('a tab whose run is not running is closed by the sweep', { skip }, async () => {
  const t = await openTab(regs.other);
  try {
    keeper.registry.end('run-other');
    const out = await keeperOrder(keeper, 'sweep');
    assert.equal(out.tabsLeft, 0);
    assert.ok(!(await pagesOf()).some(p => p.id === t.targetId));
  } finally { t.c.close(); }
});

// --- the engine's side, with a made-up record and injected process calls --------------------------------------------------------
test('a frozen worker browser is ended with its data folder, and a start with no keeper is ended too', async () => {
  const { watchBrowser, startupCleanup, recordFile, workerDir } = await import('../src/signed-in-browser.mjs');
  const home = tmp();
  const cfg = { port: 19999, profileDir: join(home, 'profile'), app: 'x' };
  try {
    const dir = workerDir(cfg, home); mkdirSync(dir, { recursive: true });
    writeFileSync(recordFile(cfg, home), JSON.stringify({ pid: process.pid, at: 1, used: 1 }));
    const killed = [];
    const deps = { home, ps: () => `chrome --user-data-dir=${dir}`, kill: (p, s) => killed.push([p, s]), fetchImpl: async () => { throw new Error('frozen'); } };
    let t = 1000; const state = {};
    assert.equal(await watchBrowser(cfg, state, { ...deps, now: () => t }), 'wait');
    t += 60_000;
    assert.equal(await watchBrowser(cfg, state, { ...deps, now: () => t }), 'restarted');
    assert.deepEqual(killed, [[process.pid, 'SIGKILL']]);
    assert.ok(!existsSync(dir), 'its data folder is gone');
    assert.ok(!existsSync(recordFile(cfg, home)));
    assert.equal(await watchBrowser(cfg, state, deps), 'none');
    // a data folder no running browser uses goes at the start
    mkdirSync(dir, { recursive: true });
    await startupCleanup(cfg, { home, stateDir: home });
    assert.ok(!existsSync(dir));
  } finally { rmSync(home, { recursive: true, force: true }); }
});
