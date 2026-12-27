// A Chrome the owner signed in to once, kept running on its own profile folder and a fixed debugging port. A session
// with a screen task behind a sign-in attaches to it, so no agent ever types a password. Set in the config as
// `adapters.agent.browser: { "port": <n>, "profileDir": "<folder>", "app": "<program>" }` (private config only; the folder is the owner's).
// The probe never trusts the port alone: it asks the Chrome behind the port which process it is, reads that process's
// --user-data-dir, and refuses unless the folder is exactly the configured one (another Chrome on that port is another person's).
import { execFile as execFileCb, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { sleep } from './time.mjs';

const execFileP = promisify(execFileCb);
export const expand = (p, home = homedir()) => resolve(String(p).replace(/^~(?=\/|$)/, home));
const sameDir = (a, b) => typeof a === 'string' && a.length > 0 && resolve(a) === resolve(b);

// The one reason a machine with no browser setting gives: the run's OF_BROWSER_ERROR, `doctor` and `browser` all say these words, so
// an agent stopped by it can tell a missing setting from a browser that is down. It also names the case of a setting that names no `app`: the engine starts nothing then.
export const needsBrowser = needs => (needs ?? []).includes('signed-in-browser');
export const NO_BROWSER = 'no signed-in browser is set up on this machine (the owner sets adapters.agent.browser, with the app that made its profile)';

// The --user-data-dir value of a `ps` command line (it ends at the next ` --` flag), or null.
export function parseUserDataDir(command) {
  return /--user-data-dir=(.*?)(?= --|\s*$)/.exec(String(command ?? '').trim())?.[1] || null;
}

// One DevTools command over a browser's own debugging connection. Opens nothing in the browser.
export function cdpCommand(wsUrl, method, { timeoutMs = 5000, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((ok, fail) => {
    let ws, done = false;
    const end = (err, result) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { ws?.close(); } catch {}
      err ? fail(err) : ok(result);
    };
    const timer = setTimeout(() => end(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
    try { ws = new WebSocketImpl(wsUrl); } catch (e) { return end(e); }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params: {} }));
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m?.id !== 1) return;
      m.error ? end(new Error(m.error.message || 'command refused')) : end(null, m.result ?? {});
    };
    ws.onerror = () => end(new Error('connection failed'));
    ws.onclose = () => end(new Error('connection closed'));
  });
}

// { ok: true, cdpUrl } when the Chrome on the port runs exactly profileDir; else { ok: false, reason } (one plain line, no secrets).
export async function checkBrowser({ port, profileDir } = {}, { fetchImpl = fetch, command = cdpCommand, execFile = execFileP, home = homedir(), timeoutMs = 5000 } = {}) {
  if (!Number.isInteger(port) || !profileDir) return { ok: false, reason: NO_BROWSER };
  const want = expand(profileDir, home), cdpUrl = `http://127.0.0.1:${port}`;
  let ws;
  try {
    const res = await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    ws = res.ok ? (await res.json())?.webSocketDebuggerUrl : null;
    if (!ws) return { ok: false, reason: `nothing attachable answers on port ${port}` };
  } catch { return { ok: false, reason: `no Chrome answers on port ${port}; the signed-in browser job is not running` }; }
  try {
    const info = await command(ws, 'SystemInfo.getProcessInfo', { timeoutMs });
    const pid = info?.processInfo?.find(p => p.type === 'browser')?.id;
    const { stdout } = pid ? await execFile('ps', ['-p', String(pid), '-o', 'command=']) : { stdout: '' };
    const dir = parseUserDataDir(stdout);
    if (!sameDir(dir, want)) return { ok: false, reason: `the Chrome on port ${port} does not run the signed-in profile folder; not attaching to it` };
  } catch { return { ok: false, reason: `the Chrome on port ${port} did not say which profile folder it runs; not attaching to it` }; }
  return { ok: true, cdpUrl };
}

// The environment an agent run gets: the verified address, or the reason there is none. With no browser set, that reason
// (before, a run got neither, and two builds stopped at a sign-in page asked a question that did not name the cause).
export async function browserEnv(browser, deps) {
  const r = await checkBrowser(browser ?? {}, deps);
  return r.ok ? { OF_BROWSER_CDP: r.cdpUrl } : { OF_BROWSER_ERROR: r.reason };
}

// The browser reason a blocked agent's question names (its title, body or evidence), as one key; null when it names none. Two tickets
// stopped by the same missing browser ask one question (src/runner.mjs): the second waits on the first and takes its answer.
// The cause is the reason's first clause, so an agent that leaves out the words in brackets still names it.
const REASON = /no signed-in browser is set up on this machine|nothing attachable answers on port \d+|no Chrome answers on port \d+|the Chrome on port \d+ (?:does not run the signed-in profile folder|did not say which profile folder it runs)/i;
export function browserCause({ text = '', body = '', evidence = null } = {}) {
  const all = [text, body, ...[].concat(evidence ?? [])].map(String).join('\n').replace(/\s+/g, ' ');
  return REASON.exec(all)?.[0].toLowerCase() ?? signInCause(all);
}

// A browser that opened a sign-in or login page: one cause per host, whoever words the question. The key is the host's name without
// its www, sign-in subdomain and ending ("github.com/login" and "the GitHub sign-in page" are both "github"). Needs the word browser
// or Chrome, so a question about a sign-in button of some app is no browser cause.
const PAGE = /\b(?:sign[- ]?in|log[- ]?in)\s+page\b/i;
const hostName = h => { const p = h.toLowerCase().split('.').filter(x => !/^(?:www|login|accounts?|auth|signin|sso)$/.test(x)); return (p.length > 1 ? p.slice(0, -1) : p).at(-1) ?? null; };
function signInCause(all) {
  if (!PAGE.test(all) || !/\b(?:browser|chrome)\b/i.test(all)) return null;
  const url = /\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})/i.exec(all)?.[1];
  const word = /\b([a-z0-9][a-z0-9.-]*)\s+(?:sign[- ]?in|log[- ]?in)\s+page\b/i.exec(all)?.[1];
  const host = url ? hostName(url) : word && !/^(?:the|a|an|this|that|its|a|signed|out|a)$/i.test(word) ? hostName(word) : null;
  return host ? `sign-in page: ${host}` : null;
}

// --- The engine starts the browser itself (adapters.agent.browser.app) -------------------------------------------------
// `app` is the browser program that made the profile: a profile's sign-ins are encrypted for it, so another build opens the
// same folder signed out. When the setting is there and nothing answers on the port, the first run starts `app` hidden on that
// folder and port (127.0.0.1 only). Runs live in job processes, so what is shared is a record file beside the profile folder:
// { pid, at, used }. A browser the engine started has a record; one already running has none and is never ended.
export const idleMs = 30 * 60_000;
export const recordFile = ({ port, profileDir } = {}, home = homedir()) => resolve(expand(profileDir, home), '..', `.of-browser-${port}.json`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readRecord = file => { try { const r = JSON.parse(readFileSync(file, 'utf8')); return Number.isInteger(r?.pid) ? r : null; } catch { return null; } };

export const browserArgs = ({ port, profileDir }, home = homedir()) => ['--headless=new', `--user-data-dir=${expand(profileDir, home)}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check'];

function startProcess(app, args, home) {
  // Out of the job's tag and group: the job's watcher ends everything that carries the tag, and this browser outlives the job.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'OF_JOB_TAG' && k !== 'OF_WATCHER'));
  const child = spawn(expand(app, home), args, { detached: true, stdio: 'ignore', env });
  child.on('error', () => {});
  child.unref();
  return child;
}

// An error the engine retries and raises as the alarm `engine:browser`; never a question to the owner.
const down = reason => Object.assign(new Error(`the signed-in browser did not start: ${reason}`), { kind: 'transient', browserDown: true });

// Checks the browser; starts it when the setting names `app` and nothing answers on the port. Two runs that start together
// start it once: a lock folder beside the record is taken by one, and the other waits and attaches to what the first started.
export async function ensureBrowser(browser, deps = {}) {
  const { start = startProcess, waitMs = 30_000, stepMs = 250, home = homedir(), now = Date.now } = deps;
  const first = await checkBrowser(browser ?? {}, deps);
  const file = browser?.app && Number.isInteger(browser.port) && browser.profileDir ? recordFile(browser, home) : null;
  if (first.ok) { if (file) touch(file, now); return first; }
  if (!file || !/^no Chrome answers on port|^nothing attachable/.test(first.reason)) return first; // a port held by another profile is refused, as before
  const lock = `${file}.lock`;
  const t0 = now();
  for (;;) {
    let mine = false;
    try { mkdirSync(lock); mine = true; } catch (e) { if (e.code !== 'EEXIST') throw down(e.message); }
    if (mine) {
      try {
        const again = await checkBrowser(browser, deps);
        if (again.ok) return again;
        if (!/^no Chrome answers on port|^nothing attachable/.test(again.reason)) return again;
        const old = readRecord(file); if (old && alive(old.pid)) { try { process.kill(old.pid, 'SIGKILL'); } catch {} }
        let child;
        try { child = start(browser.app, browserArgs(browser, home), home); } catch (e) { throw down(e.message); }
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ pid: child?.pid, at: now(), used: now() }));
        while (now() - t0 < waitMs) {
          const r = await checkBrowser(browser, deps);
          if (r.ok) return r;
          if (child?.pid && !alive(child.pid)) break;
          await sleep(stepMs);
        }
        rmSync(file, { force: true });
        try { if (child?.pid) process.kill(child.pid, 'SIGKILL'); } catch {}
        throw down(`${browser.app} did not answer on port ${browser.port}`);
      } finally { rmSync(lock, { recursive: true, force: true }); }
    }
    if (now() - t0 > waitMs + 5000) { rmSync(lock, { recursive: true, force: true }); throw down('another run holds the start and did not finish'); }
    await sleep(stepMs);
    const r = await checkBrowser(browser, deps);
    if (r.ok) return r;
  }
}

function touch(file, now) { const r = readRecord(file); if (r) { try { writeFileSync(file, JSON.stringify({ ...r, used: now() })); } catch {} } }
// A run marks the browser used (at its start, while it runs, and at its end).
export const markUsed = (browser, { home = homedir(), now = Date.now } = {}) => { if (browser?.app && browser.profileDir) touch(recordFile(browser, home), now); };

// The agent environment, starting the browser when it is set to be started.
export async function startedEnv(browser, deps) {
  try { const r = await ensureBrowser(browser, deps); return r.ok ? { OF_BROWSER_CDP: r.cdpUrl } : { OF_BROWSER_ERROR: r.reason }; }
  catch (e) { if (e?.browserDown) throw e; return { OF_BROWSER_ERROR: String(e?.message ?? e) }; }
}

// Ends the browser the engine started, once unused for `idle` ms (or at once with `force`, when the engine stops). A browser with no record is
// not ours and is never ended. Returns true when one was ended.
export function reapBrowser(browser, { force = false, idle = idleMs, home = homedir(), now = Date.now, kill = process.kill.bind(process) } = {}) {
  if (!browser?.app || !browser.profileDir || !Number.isInteger(browser.port)) return false;
  const file = recordFile(browser, home), r = readRecord(file);
  if (!r) return false;
  if (!alive(r.pid)) { rmSync(file, { force: true }); return false; }
  if (!force && now() - (r.used ?? r.at) < idle) return false;
  try { kill(r.pid, 'SIGTERM'); } catch {}
  rmSync(file, { force: true });
  return true;
}

// --- Tabs that jobs leave open -----------------------------------------------------------------------------------------
// A job that leaves a page of its local app open keeps that page running, and costs CPU for as long as the browser lives.
export const staleTabMs = 60 * 60_000;
const LOCAL = { localhost: ['127.0.0.1', '::1'], '127.0.0.1': ['127.0.0.1'], '[::1]': ['::1'] };
const connectError = (host, port) => new Promise(done => {
  const s = connect({ host, port });
  const end = code => { s.destroy(); done(code); };
  s.setTimeout(2000, () => end('ETIMEDOUT'));
  s.once('connect', () => end(null));
  s.once('error', e => end(e.code));
});
// True only when nothing listens: every address of the name turns the connection down (or this machine does not have it).
export async function portRefused(hosts, port, attempt = connectError) {
  const codes = await Promise.all(hosts.map(h => attempt(h, port)));
  return codes.includes('ECONNREFUSED') && codes.every(c => c === 'ECONNREFUSED' || c === 'EADDRNOTAVAIL');
}
const localPage = url => {
  try {
    const u = new URL(url);
    const hosts = /^https?:$/.test(u.protocol) && Object.hasOwn(LOCAL, u.hostname) ? LOCAL[u.hostname] : null;
    return hosts && { hosts, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)) };
  } catch { return null; }
};

// One look at the open tabs of the browser the engine started; `state` carries what earlier looks saw. A local page is closed when its
// port refused two looks in a row, or when its address and title have not changed for `maxAge` (the engine cannot tell which running
// job uses which tab). Remote pages, the browser's own pages and the last page stay. Returns the addresses closed.
export async function closeStaleTabs(browser, state = new Map(), deps = {}) {
  const { fetchImpl = fetch, refused = portRefused, command = cdpCommand, home = homedir(), now = Date.now, maxAge = staleTabMs, timeoutMs = 5000 } = deps;
  const r = browser?.app && browser.profileDir && Number.isInteger(browser.port) ? readRecord(recordFile(browser, home)) : null;
  if (!r || !alive(r.pid)) { state.clear(); return []; }
  const base = `http://127.0.0.1:${browser.port}`;
  const get = async path => {
    const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res;
  };
  const pages = (await (await get('/json/list')).json()).filter(t => t?.type === 'page');
  for (const id of state.keys()) if (!pages.some(t => t.id === id)) state.delete(id);
  const stale = [];
  for (const t of pages) {
    const at = localPage(t.url);
    if (!at) { state.delete(t.id); continue; }
    const was = state.get(t.id), same = was?.url === t.url && was.title === t.title;
    const dead = await refused(at.hosts, at.port);
    const seen = { url: t.url, title: t.title, since: same ? was.since : now(), dead: dead ? (was?.url === t.url ? was.dead : 0) + 1 : 0 };
    state.set(t.id, seen);
    if (seen.dead >= 2 || now() - seen.since >= maxAge) stale.push(t);
  }
  if (!stale.length) return [];
  // The record alone is not proof: the Chrome on the port must be the very process the engine started, on the signed-in folder.
  let pid;
  const check = await checkBrowser(browser, { ...deps, fetchImpl, home, timeoutMs, command: async (...a) => { const info = await command(...a); pid = info?.processInfo?.find(p => p.type === 'browser')?.id; return info; } });
  if (!check.ok || pid !== r.pid) return [];
  const closed = [], failed = [];
  let left = pages.length;
  for (const t of stale) {
    if (left <= 1) break;
    try { await get(`/json/close/${encodeURIComponent(t.id)}`); left--; closed.push(t.url); state.delete(t.id); }
    catch (e) { failed.push(e.message); }
  }
  if (failed.length) throw new Error(`${failed.length} tab(s) did not close: ${failed[0]}`);
  return closed;
}

// The timer's form of it: it never rejects, never runs two looks at once, and keeps what it saw between them.
export function tabCloser(browserNow, { log = m => console.error(m), ...deps } = {}) {
  const state = new Map();
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try { await closeStaleTabs(browserNow(), state, deps); }
    catch (e) { log(`browser tabs: ${e.message}`); }
    finally { busy = false; }
  };
}

// The doctor's one line: the last import of the cookies, the state of the worker browser and the last check, from the newest lines of
// browser-imports.jsonl and browser-starts.jsonl in the state folder. A file that is missing or holds no readable line says "none yet".
// A row: { at, result } for an import; { at, state } for a start; { at, check } for a check (a row may hold more than one of these).
export function browserLine(stateDir) {
  const rows = name => { try { return readFileSync(join(stateDir, name), 'utf8').split('\n').flatMap(l => { try { const r = JSON.parse(l); return r && typeof r === 'object' ? [r] : []; } catch { return []; } }); } catch { return []; } };
  const last = (list, key) => list.findLast(r => r[key] != null), said = (r, key) => (r ? `${r.at ?? 'at an unknown time'} ${r[key]}` : 'none yet');
  const starts = rows('browser-starts.jsonl'), imp = last(rows('browser-imports.jsonl'), 'result'), state = last(starts, 'state');
  return `last import: ${said(imp, 'result')}; worker browser: ${state ? state.state : 'none yet'}; last check: ${said(last(starts, 'check'), 'check')}`;
}
