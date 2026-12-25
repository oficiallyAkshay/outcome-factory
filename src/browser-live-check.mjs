// `outcome-factory browser check --live`: does a clone of the owner's Chrome profile open signed in, hidden, and leave the owner's
// Chrome alone? It tries up to three ways in order, stops at the first that passes all 9 checks, and writes
// `<state folder>/browser-check.json`. Logic here is pure or takes its helpers as arguments; `liveWay` is the one part that
// starts real processes (the stand-in server, `open`, `lsof`, `lsappinfo`, `ps` and a hidden browser on a folder of its own).
import { spawn, execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const execFileP = promisify(execFileCb);
export const CHECKS = ['signed-in', 'second-site', 'no-dock', 'no-window', 'link-open', 'link-closed', 'dock-click', 'file-open', 'quit-apart'];
export const WAYS = ['A', 'B', 'C'];
const CLOSED_PHASE = ['link-closed', 'dock-click']; // these wait until the owner has closed Chrome by himself
export const APP = '/Applications/Google Chrome.app';
export const BIN = `${APP}/Contents/MacOS/Google Chrome`;
export const BUNDLE = 'com.google.Chrome';
const DAY = 24 * 3600_000;

// --- result ------------------------------------------------------------------------------------------------------------
const failed = w => w.checks.some(c => c.ok === false);
const passed = w => w.checks.length === CHECKS.length && w.checks.every(c => c.ok === true);
// The first way with no failed check (a check still waiting counts), else the last way tried.
export const chooseWay = tried => tried.find(w => !failed(w)) ?? tried.at(-1) ?? { way: null, checks: [] };
export function buildResult(tried, at) {
  const chosen = chooseWay(tried);
  return { at: new Date(at).toISOString(), way: chosen.way, checks: chosen.checks.map(({ name, ok, why }) => ({ name, ok, why })), tried: tried.filter(w => w !== chosen) };
}
// 0 all 9 pass; 1 a check failed or no way ran; 2 a check waits for the owner to close Chrome; 3 it waited over 24 hours: ask him once.
export function exitCode(r) {
  if (r.ask) return 3;
  if (r.checks.some(c => c.ok === null)) return 2;
  return r.way && passed(r) ? 0 : 1;
}
export const resultFile = stateDir => join(stateDir, 'browser-check.json');
export function writeResult(stateDir, result) { const p = resultFile(stateDir); writeFileSync(p, JSON.stringify(result, null, 2) + '\n'); return p; }
const readResult = stateDir => { try { const r = JSON.parse(readFileSync(resultFile(stateDir), 'utf8')); return r?.way && Array.isArray(r.checks) ? r : null; } catch { return null; } };

// The three ways in order. `deps.runWay(way, ctx, only?)` returns { way, checks }; `deps.ownerPid()` the owner's Chrome process id or null.
// A rerun after a wait fills in only the checks that waited, never opens a second link in a loop.
export async function runLive(ctx, deps) {
  const now = (ctx.now ?? Date.now)();
  const prev = readResult(ctx.stateDir);
  const waiting = prev?.checks.filter(c => c.ok === null).map(c => c.name) ?? [];
  let tried = [], from = 0;
  if (waiting.length) {
    if ((await deps.ownerPid()) !== null) return { ...prev, ...(now - Date.parse(prev.at) > DAY ? { ask: true } : {}) };
    const more = await deps.runWay(prev.way, ctx, waiting);
    const merged = { way: prev.way, checks: prev.checks.map(c => more.checks.find(m => m.name === c.name) ?? c) };
    from = WAYS.indexOf(prev.way) + 1;
    if (!failed(merged)) { const r = buildResult([merged, ...prev.tried], now); writeResult(ctx.stateDir, r); return r; }
    tried = [...prev.tried, merged];
  }
  for (const way of WAYS.slice(from)) {
    const w = await deps.runWay(way, ctx);
    tried.push(w);
    if (!failed(w)) break;
  }
  const r = buildResult(tried, now);
  writeResult(ctx.stateDir, r);
  return r;
}

// --- texts read from the system -----------------------------------------------------------------------------------------
// `lsappinfo list`: one block for each app: ` 1) "Name" ASN:...:` then lines holding `pid = N ... type="Foreground"`.
export function parseLsappinfo(text) {
  const out = [];
  for (const block of String(text ?? '').split(/^\s*\d+\)\s+(?=")/m).slice(1)) {
    const name = /^"([^"]*)"/.exec(block)?.[1], pid = /\bpid = (\d+)/.exec(block)?.[1], type = /\btype="(\w+)"/.exec(block)?.[1];
    if (name !== undefined && pid) out.push({ name, pid: Number(pid), type: type ?? null });
  }
  return out;
}
// `lsappinfo info -only pid <asn>`: `"pid"=1282`.
export const parseFrontPid = text => { const m = /"pid"\s*=\s*(\d+)/.exec(String(text ?? '')); return m ? Number(m[1]) : null; };
// `lsof -Fpc`: lines `p<pid>` then `c<command>`.
export function parseLsof(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line[0] === 'p') out.push({ pid: Number(line.slice(1)), command: '' });
    else if (line[0] === 'c' && out.length) out.at(-1).command = line.slice(1);
  }
  return out;
}
// Which Chrome a process command belongs to. `hidden` marks are the check's own folders (clone, app copy); `owner` marks the installed app.
export function classifyClient(command, { hidden = [], owner = [] } = {}) {
  const c = String(command ?? '');
  if (hidden.some(m => c.includes(m))) return 'hidden';
  return owner.some(m => c.includes(m)) ? 'owner' : 'other';
}
// The owner's Chrome: the main process of `bin` that is not headless and runs none of the check's folders. `ps -axo pid=,command=` text.
export function findOwnerChrome(psText, bin, hiddenMarks = []) {
  for (const line of String(psText ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || !m[2].startsWith(bin) || / --type=/.test(m[2]) || /--headless/.test(m[2]) || hiddenMarks.some(h => m[2].includes(h))) continue;
    if (/--user-data-dir=/.test(m[2]) && /\.outcome-factory/.test(m[2])) continue; // the engine's own browser
    return Number(m[1]);
  }
  return null;
}
// `ps -axo pid=,ppid=` text: a process and everything below it.
export function descendants(psText, root) {
  const kids = new Map();
  for (const line of String(psText ?? '').split('\n')) { const m = /^\s*(\d+)\s+(\d+)/.exec(line); if (m) kids.set(Number(m[2]), [...(kids.get(Number(m[2])) ?? []), Number(m[1])]); }
  const out = [root], seen = new Set([root]);
  for (const p of out) for (const k of kids.get(p) ?? []) if (!seen.has(k)) { seen.add(k); out.push(k); }
  return out;
}

// --- the copy ----------------------------------------------------------------------------------------------------------
const LEFT_OUT = /^(Cache|Code Cache|GPUCache|DawnCache|GrShaderCache|ShaderCache|Media Cache|Extensions|Extension .*|Local Extension Settings|Sync Extension Settings|Sessions|Current (Session|Tabs)|Last (Session|Tabs)|History.*|Visited Links|Top Sites.*|Favicons.*|Shortcuts.*|Downloads?|Download Service|Service Worker|blob_storage|crashpad|Crashpad|BrowserMetrics.*|Safe Browsing.*|optimization_guide.*|Singleton.*)$/;
// What to copy: `Local State` and the profile folder as top entries; inside the profile, the names kept and the names left out.
export function cloneEntries(profileNames, from = 'Default') {
  return { top: ['Local State', from], keep: profileNames.filter(n => !LEFT_OUT.test(n)), left: profileNames.filter(n => LEFT_OUT.test(n)) };
}
export function parseSites(text) {
  let list;
  try { list = JSON.parse(text); } catch { throw new Error('the sites file is not JSON'); }
  if (!Array.isArray(list) || list.length < 2) throw new Error('the sites file needs two sites');
  for (const s of list) for (const k of ['name', 'address', 'signedInMark']) if (typeof s?.[k] !== 'string' || !s[k]) throw new Error(`a site has no ${k}`);
  return list.slice(0, 2).map(({ name, address, signedInMark }) => ({ name, address, signedInMark }));
}

// --- sites: one page read through a browser's debugging address -----------------------------------------------------------
export async function siteCheck(site, read) {
  try {
    const html = await read(site.address);
    return String(html).includes(site.signedInMark)
      ? { ok: true, why: `the signed-in mark of ${site.name} shows` }
      : { ok: false, why: `the signed-in mark of ${site.name} is not on the page` };
  } catch (e) { return { ok: false, why: `${site.name} did not load: ${e.message}` }; }
}
// One DevTools connection: send(method, params) -> result.
export function cdpSession(wsUrl, { timeoutMs = 20_000, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((ok, fail) => {
    const ws = new WebSocketImpl(wsUrl), waits = new Map(); let id = 0;
    ws.onerror = () => fail(new Error('connection failed'));
    ws.onclose = () => { for (const w of waits.values()) w.fail(new Error('connection closed')); };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      const w = waits.get(m.id); if (!w) return;
      waits.delete(m.id); clearTimeout(w.t);
      m.error ? w.fail(new Error(m.error.message || 'command refused')) : w.ok(m.result ?? {});
    };
    ws.onopen = () => ok({
      send: (method, params = {}) => new Promise((o, f) => { const n = ++id, t = setTimeout(() => { waits.delete(n); f(new Error(`${method}: no answer`)); }, timeoutMs); waits.set(n, { ok: o, fail: f, t }); ws.send(JSON.stringify({ id: n, method, params })); }),
      close: () => { try { ws.close(); } catch {} },
    });
  });
}
// A reader for siteCheck: opens a new tab of the browser at `base`, waits for the page to finish loading, returns its HTML, closes only that tab.
export function readPageViaBrowser(base, { fetchImpl = fetch, settleMs = 1500 } = {}) {
  return async address => {
    const t = await (await fetchImpl(`${base}/json/new?${encodeURIComponent(address)}`, { method: 'PUT' })).json();
    const s = await cdpSession(t.webSocketDebuggerUrl);
    try {
      for (let i = 0; i < 120; i++) { // the page's own state, polled
        if ((await s.send('Runtime.evaluate', { expression: 'document.readyState' })).result?.value === 'complete') break;
        await new Promise(r => setTimeout(r, 250));
      }
      await new Promise(r => setTimeout(r, settleMs)); // a page that draws its signed-in mark after load
      return (await s.send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML' })).result?.value ?? '';
    } finally { s.close(); try { await fetchImpl(`${base}/json/close/${t.id}`); } catch {} }
  };
}

// --- the live ways ---------------------------------------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, step = 100) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); } }
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_')));
const SWIFT = 'import CoreGraphics\nlet pids = Set(CommandLine.arguments.dropFirst().compactMap { Int32($0) })\nlet list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []\nprint(list.filter { pids.contains(($0[kCGWindowOwnerPID as String] as? Int32) ?? -1) }.count)\n';

export function liveContext({ home = homedir(), env = process.env, from = 'Default', sites, stateDir, run = async (c, a) => (await execFileP(c, a, { maxBuffer: 16e6 })).stdout, now = Date.now } = {}) {
  const root = join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  const ps = () => run('ps', ['-axo', 'pid=,command=']).catch(() => '');
  return {
    home, from, sites, stateDir, now, run, root, env, factoryDir: join(home, '.outcome-factory', 'browser'),
    ownerPid: async () => findOwnerChrome(await ps(), BIN, []),
  };
}

async function frontPid(run) {
  try { const asn = (await run('lsappinfo', ['front'])).trim(); return parseFrontPid(await run('lsappinfo', ['info', '-only', 'pid', asn])); } catch { return null; }
}

// Copies the profile with APFS clones (`cp -c`): Local State and the profile folder, without caches, extensions, open tabs, history and downloads.
async function cloneProfile(ctx, dest) {
  const e = cloneEntries(readdirSync(join(ctx.root, ctx.from)), ctx.from);
  mkdirSync(join(dest, ctx.from), { recursive: true });
  await ctx.run('cp', ['-c', join(ctx.root, 'Local State'), join(dest, 'Local State')]);
  for (const n of e.keep) await ctx.run('cp', ['-cR', join(ctx.root, ctx.from, n), join(dest, ctx.from, n)]).catch(() => {});
  return e;
}

async function startHidden(bin, dir, ctx) {
  rmSync(join(dir, 'DevToolsActivePort'), { force: true });
  const child = spawn(bin, ['--headless=new', `--user-data-dir=${dir}`, `--profile-directory=${ctx.from}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check'], { stdio: 'ignore', env: cleanEnv() });
  let exited = false; child.on('exit', () => { exited = true; }); child.on('error', () => { exited = true; });
  const port = await until(() => { if (exited) return -1; try { return Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0; } catch { return 0; } }, 30_000, 100);
  if (!port || port < 0) { try { child.kill('SIGKILL'); } catch {} throw new Error('the hidden browser did not open a debugging port'); }
  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    if (!(await until(() => exited, 10_000))) { child.kill('SIGKILL'); await until(() => exited, 5000); }
  };
  return { pid: child.pid, base: `http://127.0.0.1:${port}`, stop };
}

// Runs one way on one clone. `only` limits it to the named checks (the ones that waited). Everything it starts it ends and deletes.
export async function liveWay(way, ctx, only) {
  const want = n => !only || only.includes(n);
  const id = `live-check-${ctx.now()}-${way}`, work = join(ctx.factoryDir, id), clone = join(work, 'clone');
  const out = [], add = (name, r) => { if (want(name)) out.push({ name, ok: r.ok, why: r.why }); };
  const marks = { hidden: [work], owner: [`${APP}/`] };
  let hidden, server;
  const ownerBefore = await ctx.ownerPid();
  const wroteBefore = new Set(existsSync(ctx.root) ? readdirSync(ctx.root) : []);
  try {
    mkdirSync(work, { recursive: true });
    await cloneProfile(ctx, clone);
    let bin = BIN;
    if (way === 'B') { await ctx.run('cp', ['-cR', APP, join(work, 'Google Chrome.app')]); bin = join(work, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'); }
    const frontBefore = await frontPid(ctx.run);
    hidden = await startHidden(bin, clone, ctx);
    if (way === 'C') hidden = await carryToTesting(hidden, clone, work, ctx);
    const tree = descendants(await ctx.run('ps', ['-axo', 'pid=,ppid=']), hidden.pid);
    const read = readPageViaBrowser(hidden.base);
    for (const [i, name] of ['signed-in', 'second-site'].entries()) if (want(name)) add(name, ctx.sites?.[i] ? await siteCheck(ctx.sites[i], read) : { ok: false, why: 'no sites file was given' });
    if (want('no-dock')) { const bad = parseLsappinfo(await ctx.run('lsappinfo', ['list'])).filter(a => tree.includes(a.pid) && a.type === 'Foreground'); add('no-dock', { ok: !bad.length, why: bad.length ? `${bad.length} hidden process(es) are foreground apps` : 'no hidden process is a foreground app' }); }
    if (want('no-window')) {
      let n; try { writeFileSync(join(work, 'win.swift'), SWIFT); n = Number((await ctx.run('swift', [join(work, 'win.swift'), ...tree.map(String)])).trim()); } catch { n = NaN; }
      const frontAfter = await frontPid(ctx.run);
      add('no-window', Number.isNaN(n) ? { ok: false, why: 'the windows of the hidden process could not be listed' } : { ok: n === 0 && frontAfter === frontBefore, why: `${n} window(s) on screen; front app ${frontAfter === frontBefore ? 'unchanged' : 'changed'}` });
    }
    // A stand-in server: it sees which process asked.
    const hits = new Map();
    server = createServer((req, res) => { hits.get(req.url)?.(req.socket.remotePort); res.setHeader('content-type', 'text/html'); res.end(`<!doctype html><title>factory check</title><p>This page is a factory check. It is safe to close.</p>${req.url.startsWith('/file') ? '<img src="/pixel">' : ''}`); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const who = async (path, launch) => {
      const asked = new Promise(r => hits.set(path, r));
      await launch(`http://127.0.0.1:${port}${path}`);
      const clientPort = await Promise.race([asked, sleep(20_000).then(() => null)]);
      if (!clientPort) return { ok: false, why: 'no browser asked the stand-in server within 20 seconds' };
      const procs = parseLsof(await ctx.run('lsof', ['-nP', `-iTCP@127.0.0.1:${clientPort}`, '-Fpc']).catch(() => '')).filter(p => p.pid !== process.pid);
      const kinds = [];
      for (const p of procs) kinds.push(classifyClient(await ctx.run('ps', ['-p', String(p.pid), '-o', 'command=']).catch(() => ''), marks));
      const k = kinds.find(x => x !== 'other') ?? 'other';
      return { ok: k === 'owner', why: k === 'owner' ? 'the request came from the owner’s Chrome' : k === 'hidden' ? 'the request came from the hidden Chrome' : 'the request came from a process that is not Chrome' };
    };
    const open = url => ctx.run('open', [url]);
    if (ownerBefore !== null) {
      if (want('link-open')) add('link-open', await who('/link-open', open));
      if (want('file-open')) { const f = join(work, 'check.html'); writeFileSync(f, `<!doctype html><title>factory check</title><p>Factory check.</p><img src="http://127.0.0.1:${port}/file-open">`); add('file-open', await who('/file-open', () => ctx.run('open', [f]))); }
      for (const n of CLOSED_PHASE) if (want(n)) add(n, { ok: null, why: 'waits until the owner has closed Chrome by himself' });
    } else {
      if (want('link-closed')) add('link-closed', await who('/link-closed', open));
      if (want('dock-click')) {
        await ctx.run('open', ['-b', BUNDLE]);
        const owner = await until(() => ctx.ownerPid(), 20_000, 500), front = await frontPid(ctx.run);
        add('dock-click', { ok: owner !== null && owner !== hidden.pid && front !== hidden.pid, why: owner !== null ? 'the owner’s Chrome answered, not the hidden one' : 'no owner Chrome answered' });
      }
      for (const n of ['link-open', 'file-open']) if (want(n)) add(n, { ok: null, why: 'needs the owner’s Chrome open' });
    }
    if (want('quit-apart')) {
      await hidden.stop(); const gone = hidden.pid; hidden = null;
      const after = await ctx.ownerPid(), left = readdirSync(ctx.root).filter(n => !wroteBefore.has(n) && n.includes(id));
      add('quit-apart', ownerBefore === null ? { ok: null, why: 'needs the owner’s Chrome open' }
        : { ok: after === ownerBefore && !left.length && (await ctx.run('ps', ['-p', String(gone)]).then(() => false, () => true)), why: after === ownerBefore ? `the owner’s Chrome kept its process id; ${left.length} file(s) of the check in his folder` : 'the owner’s Chrome process id changed' });
    }
  } catch (e) {
    for (const name of CHECKS) if (want(name) && !out.some(c => c.name === name)) out.push({ name, ok: false, why: `the way stopped: ${e.message}` });
  } finally {
    try { await hidden?.stop(); } catch {}
    await new Promise(r => (server ? server.close(r) : r()));
    rmSync(work, { recursive: true, force: true });
  }
  return { way, checks: CHECKS.filter(want).map(n => out.find(c => c.name === n)) };
}

// Way C: the installed Chrome (hidden, on the clone) gives its cookies over DevTools; Chrome for Testing starts on a folder of its own with them.
async function carryToTesting(first, clone, work, ctx) {
  const session = await cdpSession((await (await fetch(`${first.base}/json/version`)).json()).webSocketDebuggerUrl);
  let cookies;
  try { cookies = (await session.send('Storage.getCookies')).cookies ?? []; } finally { session.close(); }
  await first.stop();
  const testing = join(work, 'testing');
  mkdirSync(join(testing, ctx.from), { recursive: true });
  for (const n of ['Local Storage', 'IndexedDB']) if (existsSync(join(clone, ctx.from, n))) await ctx.run('cp', ['-cR', join(clone, ctx.from, n), join(testing, ctx.from, n)]);
  const bin = ctx.env.CHROME || join(ctx.factoryDir, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
  const second = await startHidden(bin, testing, ctx);
  const s2 = await cdpSession((await (await fetch(`${second.base}/json/version`)).json()).webSocketDebuggerUrl);
  try { await s2.send('Storage.setCookies', { cookies: cookies.map(({ name, value, domain, path, secure, httpOnly, sameSite, expires }) => ({ name, value, domain, path, secure, httpOnly, sameSite, ...(expires > 0 ? { expires } : {}) })) }); } finally { s2.close(); }
  return second;
}

// The command: reads the settings and the sites file, runs the ways, prints the table.
export async function browserCheckLive({ config, sitesFile, stateDir, log = console.log, ...rest } = {}) {
  const setting = config?.adapters?.agent?.browser ?? {};
  const sites = sitesFile ? parseSites(readFileSync(resolve(sitesFile), 'utf8')) : null;
  if (!sites) throw new Error('give the two sites with --sites <file>');
  const ctx = liveContext({ from: setting.from ?? 'Default', sites, stateDir, ...rest });
  const r = await runLive(ctx, { ownerPid: ctx.ownerPid, runWay: liveWay });
  log(`way ${r.way}`); for (const c of r.checks) log(`${c.ok === true ? 'pass' : c.ok === null ? 'wait' : 'FAIL'}  ${c.name}: ${c.why}`);
  for (const t of r.tried) log(`tried way ${t.way}: ${t.checks.filter(c => c.ok === false).map(c => c.name).join(', ') || 'waiting'} not passed`);
  return r;
}
