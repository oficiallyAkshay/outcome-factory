// `outcome-factory browser check --live`: do the owner's cookies, imported into the worker's own hidden Chrome for Testing, open
// signed-in pages, and does the owner's own Chrome stay untouched? It starts the worker's browser on a new temporary folder,
// imports the cookies of two sites (src/cookie-import.mjs), runs 9 checks, ends the browser, deletes the folder and writes
// `<state folder>/browser-check.json`: { at, way: 'import', checks: [{ name, ok, why }] }.
// The sites are "site 1" and "site 2" in the file and in every output: no name, no address and no cookie value.
// Logic is pure or takes its helpers as arguments (`system`); `systemProbes` is the one part that reads the real machine
// (ps, lsappinfo, lsof, open, a window count), and `startWorker` the one that starts a browser.
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { chromePath } from '../scripts/chrome.mjs';
import { importCookies, keychainKey } from './cookie-import.mjs';
import { QUIET_FLAGS, focusTaken, parseFrontPid } from './signed-in-browser.mjs';
import { grayOf } from './pictures.mjs';
import { sleep } from './time.mjs';
import { launchChrome } from './cdp-link.mjs';
import { alive } from './proc-start.mjs';

const LOOPBACK = '127.0.0.1';

const execFileP = promisify(execFileCb);
export const CHECKS = ['signed-in', 'second-site', 'pictures', 'no-dock', 'no-window', 'chrome-untouched', 'no-values', 'link-apart', 'file-apart'];
export const KEYCHAIN_WAIT_MS = 5 * 60_000;
export const KEYCHAIN_LINE = 'The first run shows a macOS keychain approval window; this command waits up to 5 minutes for it.';
const MIN_VALUE = 8; // a shorter value would match any text by chance: it is not scanned for

// --- names that never leave the command -----------------------------------------------------------------------------------
export const siteName = i => `site ${i + 1}`;
// One text with every site name, address, host and cookie value replaced.
export function scrub(text, sites = [], values = []) {
  let t = String(text ?? '');
  const swap = (needle, word) => { if (needle && String(needle).length >= 3) t = t.split(String(needle)).join(word); };
  for (const v of [...new Set(values)].filter(v => String(v).length >= MIN_VALUE).sort((a, b) => b.length - a.length)) swap(v, '[value]');
  sites.forEach((s, i) => { let host = ''; try { host = new URL(s.address).host; } catch {} for (const n of [s.address, host, s.name]) swap(n, siteName(i)); });
  return t;
}

// --- result ------------------------------------------------------------------------------------------------------------
export function buildResult(checks, at) {
  return { at: new Date(at).toISOString(), way: 'import', checks: CHECKS.map(name => { const c = checks.find(x => x.name === name); return { name, ok: c ? c.ok === true : false, why: c ? c.why : 'the check did not run' }; }) };
}
// 0 only when all 9 pass.
export function exitCode(r) {
  if (r?.leftover) return 1;
  return r?.way === 'import' && r.checks?.length === CHECKS.length && r.checks.every(c => c.ok === true) ? 0 : 1;
}
export const resultFile = stateDir => join(stateDir, 'browser-check.json');
export function writeResult(stateDir, result) { mkdirSync(stateDir, { recursive: true }); const p = resultFile(stateDir); writeFileSync(p, JSON.stringify({ at: result.at, way: result.way, checks: result.checks }, null, 2) + '\n'); return p; }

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
export { parseFrontPid };
// `lsof -Fpc`: lines `p<pid>` then `c<command>`.
export function parseLsof(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line[0] === 'p') out.push({ pid: Number(line.slice(1)), command: '' });
    else if (line[0] === 'c' && out.length) out.at(-1).command = line.slice(1);
  }
  return out;
}
// `ps -axo pid=,ppid=,command=` text.
export function parsePs(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }); }
  return out;
}
// A process and everything below it.
export function descendants(procs, root) {
  const out = [root], seen = new Set([root]);
  for (const p of out) for (const k of procs) if (k.ppid === p && !seen.has(k.pid)) { seen.add(k.pid); out.push(k.pid); }
  return out;
}
// The owner's Chrome: the main process of the installed app (not a helper, not headless, not the check's own folder).
export function findOwnerChrome(procs, { skip = [] } = {}) {
  const p = procs.find(x => /Google Chrome\.app\/Contents\/MacOS\/Google Chrome(?: |$)/.test(x.command) && !/ --type=/.test(x.command) && !/--headless/.test(x.command) && !skip.some(s => x.command.includes(s)));
  return p ? p.pid : null;
}
// Which browser a process command belongs to: the worker's (its folder is in the command) or another.
export const classifyClient = (command, hiddenMarks = []) => hiddenMarks.some(m => m && String(command ?? '').includes(m)) ? 'hidden' : 'other';

// --- the 9 checks, each a pure function ---------------------------------------------------------------------------------
export function noDock(apps, pids) {
  const bad = apps.filter(a => pids.includes(a.pid) && a.type !== 'BackgroundOnly' && a.type !== 'UIElement');
  return bad.length ? { ok: false, why: `${bad.length} process(es) of the worker's browser are listed as apps (${[...new Set(bad.map(a => a.type))].join(', ')})` } : { ok: true, why: 'no process of the worker\'s browser is listed as a foreground app' };
}
// Focus is taken only when the front app is the worker's browser or one of its processes (`tree`): the rule of the start and the hourly look.
export function noWindow({ windows, frontAfter, tree = [] }) {
  if (!Number.isInteger(windows)) return { ok: false, why: 'the windows of the worker\'s browser could not be counted' };
  const taken = focusTaken(frontAfter, tree);
  return { ok: windows === 0 && taken !== true, why: `${windows} window(s) on screen; ${taken === true ? 'the worker\'s browser came to the front' : taken === null ? 'the front app could not be read' : 'the worker\'s browser is not in front'}` };
}
// A PNG with one flat colour (or one that cannot be read) is no picture of a page.
export function pictureCheck(pngs) {
  const bad = [];
  pngs.forEach((png, i) => {
    const g = png ? grayOf(png) : null;
    if (!g) return bad.push(`${siteName(i)} has no readable picture`);
    let lo = 255, hi = 0; for (const v of g.gray) { if (v < lo) lo = v; if (v > hi) hi = v; if (hi - lo > 8) break; }
    if (hi - lo <= 8) bad.push(`${siteName(i)} is one flat colour`);
  });
  return bad.length ? { ok: false, why: bad.join('; ') } : { ok: true, why: `${pngs.length} pictures saved, none flat` };
}
// Before: { pid, cookie: { name, size }, entries, procs }. After: the same, read again. `startedOnProfile`: processes new since `before`
// whose command names his profile folder and that are no part of his own Chrome.
// Does the command name this folder or a path in it? A folder whose name only starts the same (`Chrome for Testing`) is another one.
const namesFolder = (command, root) => command.split(root).slice(1).some(rest => !/^[\w.-]| for Testing/.test(rest.slice(0, 12)));
export function startedOnProfile(procsBefore, procsAfter, root, ownerPid) {
  const had = new Set(procsBefore.map(p => p.pid)), mine = ownerPid ? new Set(descendants(procsAfter, ownerPid)) : new Set();
  return procsAfter.filter(p => !had.has(p.pid) && namesFolder(p.command, root) && !mine.has(p.pid)).length;
}
export function chromeUntouched({ before, after, started }) {
  const why = [];
  if (before.pid !== null && after.pid !== before.pid) why.push('his Chrome changed its process id');
  if (before.pid === null && after.pid !== null) why.push('his Chrome was started');
  if (started > 0) why.push(`${started} process(es) started on his profile folder`);
  const wrote = after.entries.filter(n => !before.entries.includes(n));
  if (wrote.length) why.push(`${wrote.length} file(s) new in his profile folder`);
  if (before.cookie.name !== after.cookie.name || before.cookie.size !== after.cookie.size) why.push('his cookie file changed its name or size');
  return why.length ? { ok: false, why: why.join('; ') } : { ok: true, why: 'his Chrome kept its state and his profile folder holds nothing new' };
}
export function noValues(texts, values) {
  const long = [...new Set(values)].filter(v => String(v).length >= MIN_VALUE);
  const hit = new Set();
  for (const [place, text] of Object.entries(texts)) for (const v of long) if (String(text).includes(v)) hit.add(place);
  return hit.size ? { ok: false, why: `a cookie value is in: ${[...hit].join(', ')}` } : { ok: true, why: `none of ${long.length} imported values is in the result file, the output or the log` };
}
export function apart(kind, { asked, client }) {
  if (!asked) return { ok: false, why: 'no browser asked the stand-in server within 20 seconds' };
  return client === 'hidden' ? { ok: false, why: `the ${kind} reached the worker's browser` } : { ok: true, why: `the ${kind} did not reach the worker's browser` };
}

export function parseSites(text) {
  let list;
  try { list = JSON.parse(text); } catch { throw new Error('the sites file is not JSON'); }
  if (!Array.isArray(list) || list.length < 2) throw new Error('the sites file needs two sites');
  for (const s of list.slice(0, 2)) {
    for (const k of ['name', 'address', 'signedInMark']) if (typeof s?.[k] !== 'string' || !s[k]) throw new Error(`a site has no ${k}`);
    try { new URL(s.address); } catch { throw new Error('a site address is not a web address'); }
  }
  return list.slice(0, 2).map(({ name, address, signedInMark }) => ({ name, address, signedInMark }));
}

// --- DevTools -------------------------------------------------------------------------------------------------------------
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
async function until(fn, ms, step = 100) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); } }
const markExpr = mark => `(() => { const m = ${JSON.stringify(mark)}; if (document.documentElement.outerHTML.includes(m)) return true; try { return !!document.querySelector(m); } catch { return false; } })()`;

// Opens `address` in a new tab of the browser at `base`, waits (by the page's own state) for the signed-in mark, then takes a picture.
// Returns { ok, why, png }, and with `whileOpen` also `owned`: its answer, asked while the tab is still open. Closes only the tab it opened.
export async function readSite(base, site, { fetchImpl = fetch, waitMs = 30_000, whileOpen = null } = {}) {
  let tab, s;
  const look = async r => (whileOpen ? { ...r, owned: await Promise.resolve().then(whileOpen).catch(() => null) } : r);
  try {
    tab = await (await fetchImpl(`${base}/json/new?${encodeURIComponent(site.address)}`, { method: 'PUT' })).json();
    s = await cdpSession(tab.webSocketDebuggerUrl);
    await s.send('Page.enable');
    const seen = await until(async () => (await s.send('Runtime.evaluate', { expression: markExpr(site.signedInMark) }).catch(() => ({}))).result?.value === true, waitMs, 250);
    if (!seen) return await look({ ok: false, why: 'the signed-in mark is not on the page', png: null });
    const shot = await s.send('Page.captureScreenshot', { format: 'png' });
    return await look({ ok: true, why: 'the signed-in mark shows', png: Buffer.from(shot.data, 'base64') });
  } catch (e) { return { ok: false, why: `the page did not load: ${e.message}`, png: null }; }
  finally { s?.close(); if (tab?.id) try { await fetchImpl(`${base}/json/close/${tab.id}`); } catch {} }
}

// --- the machine ----------------------------------------------------------------------------------------------------------
const SWIFT = 'import CoreGraphics\nlet pids = Set(CommandLine.arguments.dropFirst().compactMap { Int32($0) })\nlet list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []\nprint(list.filter { pids.contains(($0[kCGWindowOwnerPID as String] as? Int32) ?? -1) }.count)\n';
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OF_')));

// What the check reads of the machine; a test replaces any of these.
export function systemProbes({ run = async (c, a) => (await execFileP(c, a, { maxBuffer: 16e6 })).stdout } = {}) {
  const ps = () => run('ps', ['-axo', 'pid=,ppid=,command=']).catch(() => '');
  const sys = {
    ps,
    lsappinfo: () => run('lsappinfo', ['list']).catch(() => ''),
    async frontPid() { try { const asn = (await run('lsappinfo', ['front'])).trim(); return parseFrontPid(await run('lsappinfo', ['info', '-only', 'pid', asn])); } catch { return null; } },
    async windowCount(pids, dir) { try { const f = join(dir, 'win.swift'); writeFileSync(f, SWIFT); return Number((await run('swift', [f, ...pids.map(String)])).trim()); } catch { return NaN; } },
    // the command line of each process that holds a connection from this client port
    async clientCommands(port) {
      const procs = parseLsof(await run('lsof', ['-nP', `-iTCP@${LOOPBACK}:${port}`, '-Fpc']).catch(() => '')).filter(p => p.pid !== process.pid);
      return Promise.all(procs.map(p => run('ps', ['-p', String(p.pid), '-o', 'command=']).catch(() => '')));
    },
    open: target => run('open', ['-g', target]), // -g: his Chrome opens the page without coming to the front
  };
  return sys;
}

// Starts the worker's browser hidden on `dir`, on a debugging port the browser picks. Returns { pid, base, stop }.
export async function startWorker(program, dir, { env = cleanEnv(), extraArgs = [] } = {}) {
  const child = launchChrome(program, [`--user-data-dir=${dir}`, '--remote-debugging-address=127.0.0.1', ...QUIET_FLAGS, ...extraArgs], 0, { stdio: 'ignore', env });
  let exited = false; child.on('exit', () => { exited = true; }); child.on('error', () => { exited = true; });
  const port = await until(() => { if (exited) return -1; try { return Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0; } catch { return 0; } }, 30_000, 100);
  if (!port || port < 0) { try { child.kill('SIGKILL'); } catch {} throw new Error('the worker\'s browser did not open a debugging port'); }
  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    if (!(await until(() => exited, 10_000))) { child.kill('SIGKILL'); await until(() => exited, 5000); }
  };
  return { pid: child.pid, base: `http://127.0.0.1:${port}`, stop };
}

// His Chrome's cookie file (name and size) and the names in his profile folder; read only.
export function ownerFolder(root, from) {
  const file = [join(root, from, 'Network', 'Cookies'), join(root, from, 'Cookies')].find(existsSync);
  const names = d => { try { return readdirSync(d).map(n => `${d === root ? '' : `${from}/`}${n}`); } catch { return []; } };
  return { cookie: file ? { name: file.slice(root.length), size: statSync(file).size } : { name: '', size: 0 }, entries: [...names(root), ...names(join(root, from))] };
}

// --- the run --------------------------------------------------------------------------------------------------------------
// ctx: { sites, stateDir, root (his Chrome folder), from, factoryDir, program, keyProvider, system, start, now }. Never touches his Chrome.
// Returns { checks (8, without no-values), captured (what was said and logged), values, leftover }.
export async function runCheck(ctx) {
  const { sites, stateDir, root, from = 'Default', factoryDir, system, now = Date.now } = ctx;
  const captured = [], values = [], checks = [];
  const say = line => captured.push(scrub(line, sites, values));
  const add = (name, r) => checks.push({ name, ok: r.ok === true, why: scrub(r.why, sites, values) });
  const real = { error: console.error, log: console.log };
  console.error = (...a) => { captured.push(a.join(' ')); };
  console.log = (...a) => { captured.push(a.join(' ')); };
  let work, browser, server, leftover = false, before = null, procs0 = [], started = 0, stopped = null;
  try {
    procs0 = parsePs(await system.ps());
    before = { pid: findOwnerChrome(procs0), ...ownerFolder(root, from) };
    say(KEYCHAIN_LINE);
    mkdirSync(factoryDir, { recursive: true });
    work = mkdtempSync(join(factoryDir, 'live-check-'));
    const dataDir = join(work, 'data'); mkdirSync(dataDir);
    const picDir = join(stateDir, 'browser-check'); mkdirSync(picDir, { recursive: true });
    let imp;
    try {
      const key = await ctx.keyProvider(); // read first: a refused or unanswered approval window starts no browser
      browser = await (ctx.start ?? startWorker)(ctx.program, dataDir, { extraArgs: ctx.extraArgs });
      const list = await (await fetch(`${browser.base}/json/list`)).json();
      const page = list.find(t => t.type === 'page') ?? await (await fetch(`${browser.base}/json/new`, { method: 'PUT' })).json();
      const relay = await cdpSession(page.webSocketDebuggerUrl);
      try {
        const wrapped = { send: (m, p) => { if (p?.value) values.push(String(p.value)); return relay.send(m, p); } };
        imp = await importCookies({ profileDir: root, from, keyProvider: async () => key, relay: wrapped, only: sites.map(s => new URL(s.address).hostname), stateDir, browsersDir: factoryDir, workerDir: work, now });
      } finally { relay.close(); }
    } catch (e) { imp = { ok: false, prompt: !!e?.refused, error: scrub(e.message, sites, values) }; }
    if (!imp.ok || !imp.cookies) {
      const why = imp.prompt ? 'the keychain approval was refused or not answered within 5 minutes' : imp.ok ? 'no cookie of the two sites was found in his Chrome' : `the import failed${imp.error ? `: ${imp.error}` : ''}`;
      stopped = scrub(why, sites, values);
      for (const name of CHECKS) if (name !== 'no-values') add(name, { ok: false, why });
    } else {
      const pngs = [];
      for (const [i, site] of sites.entries()) {
        const r = await readSite(browser.base, site);
        add(i === 0 ? 'signed-in' : 'second-site', r);
        if (r.png) writeFileSync(join(picDir, `${siteName(i).replace(' ', '-')}.png`), r.png);
        pngs.push(r.png);
      }
      add('pictures', pictureCheck(pngs));
      const procs = parsePs(await system.ps()), tree = descendants(procs, browser.pid);
      add('no-dock', noDock(parseLsappinfo(await system.lsappinfo()), tree));
      add('no-window', noWindow({ windows: await system.windowCount(tree, work), frontAfter: await system.frontPid(), tree }));
      started = startedOnProfile(procs0, procs, root, before.pid); // read before the two opens below could start his Chrome
      // a stand-in server that sees which process asked
      const hits = new Map();
      server = createServer((req, res) => { hits.get(req.url.split('?')[0])?.(req.socket.remotePort); res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>factory check</title><p>This page is a factory check. It is safe to close.</p>'); });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${server.address().port}`;
      const who = async (path, kind, launch) => {
        const asked = new Promise(r => hits.set(path, r));
        await launch(`${base}${path}`);
        const port = await Promise.race([asked, sleep(ctx.askMs ?? 20_000, { unref: true }).then(() => null)]);
        if (!port) return apart(kind, { asked: false });
        const cmds = await system.clientCommands(port);
        return apart(kind, { asked: true, client: cmds.some(c => classifyClient(c, [work]) === 'hidden') ? 'hidden' : 'other' });
      };
      add('link-apart', await who('/link', 'link', url => system.open(url)));
      const html = join(work, 'check.html');
      writeFileSync(html, `<!doctype html><title>factory check</title><p>This page is a factory check.</p><script>fetch(${JSON.stringify(`${base}/file`)}, { mode: 'no-cors' })</script>`);
      add('file-apart', await who('/file', 'file', () => system.open(html)));
    }
  } catch (e) {
    for (const name of CHECKS) if (name !== 'chrome-untouched' && name !== 'no-values' && !checks.some(c => c.name === name)) add(name, { ok: false, why: `the check stopped: ${scrub(e.message, sites, values)}` });
  } finally {
    try { await browser?.stop(); } catch {}
    await new Promise(r => (server ? server.close(r) : r()));
    if (work) rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    leftover = !!(work && existsSync(work)) || !!(browser?.pid && alive(browser.pid));
    console.error = real.error; console.log = real.log;
  }
  // His Chrome, read once everything of the check has ended. The check never reads his state with a write.
  if (!checks.some(c => c.name === 'chrome-untouched')) {
    const after = { pid: findOwnerChrome(parsePs(await system.ps())), ...ownerFolder(root, from) };
    add('chrome-untouched', before ? chromeUntouched({ before, after, started }) : { ok: false, why: 'his Chrome could not be read before the start' });
  }
  return { checks, captured, values, leftover, stopped };
}

// Joins the 8 checks with `no-values`: none of the values may be in the result file text, the output lines or the log lines.
export function finish(run, { at, sites, extraLog = [] }) {
  const partial = buildResult(run.checks, at);
  const lines = run.checks.map(c => `${c.ok ? 'pass' : 'FAIL'}  ${c.name}: ${c.why}`);
  const nv = noValues({ 'the result file': JSON.stringify(partial), 'the output': lines.join('\n'), 'the log': [...run.captured, ...extraLog].join('\n') }, run.values);
  const result = buildResult([...run.checks, { name: 'no-values', ...(run.stopped ? { ok: false, why: run.stopped } : nv) }], at);
  return { result, lines: result.checks.map(c => scrub(`${c.ok ? 'pass' : 'FAIL'}  ${c.name}: ${c.why}`, sites, run.values)), leftover: run.leftover };
}

// The command: reads the settings and the sites file, runs the check, writes the file, prints the table.
export async function browserCheckLive({ config, sitesFile, stateDir, log = console.log, home = homedir(), now = Date.now, system = systemProbes(), program = chromePath(), keyProvider = () => keychainKey({ timeoutMs: KEYCHAIN_WAIT_MS }), root, factoryDir, start, askMs, extraArgs } = {}) {
  const setting = config?.adapters?.agent?.browser ?? {};
  if (!sitesFile) throw new Error('give the two sites with --sites <file>');
  const sites = parseSites(readFileSync(resolve(sitesFile), 'utf8'));
  if (!program) throw new Error('Chrome for Testing is not installed on this machine');
  const run = await runCheck({ sites, stateDir, root: root ?? join(home, 'Library', 'Application Support', 'Google', 'Chrome'), from: setting.from ?? 'Default', factoryDir: factoryDir ?? join(home, '.outcome-factory', 'browser'), program, keyProvider, system, start, now, askMs, extraArgs });
  log(KEYCHAIN_LINE);
  const out = finish(run, { at: now(), sites });
  writeResult(stateDir, out.result);
  for (const l of out.lines) log(l);
  if (out.leftover) log('FAIL  the temporary folder or the worker\'s browser is still there');
  return { ...out.result, leftover: out.leftover };
}
