// A Chrome the owner signed in to once, kept running on its own profile folder and a fixed debugging port. A session
// with a screen task behind a sign-in attaches to it, so no agent ever types a password. Set in the config as
// `adapters.agent.browser: { "port": <n>, "profileDir": "<folder>", "app": "<program>" }` (private config only; the folder is the owner's).
// The probe never trusts the port alone: it asks the Chrome behind the port which process it is, reads that process's
// --user-data-dir, and refuses unless the folder is exactly the configured one (another Chrome on that port is another person's).
import { execFile as execFileCb, execFileSync, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { readFileSync, writeFileSync, mkdirSync, rmSync, appendFileSync, readdirSync, statSync, renameSync } from 'node:fs';
import { promisify } from 'node:util';
import { homedir, hostname } from 'node:os';
import { resolve, dirname, join, basename, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromePath } from '../scripts/chrome.mjs';
import { sleep } from './time.mjs';
import { debugPortFlag } from './cdp-link.mjs';
import { keeperOrder, KEEPER_VERSION } from './keeper.mjs';
import { importCookies } from './cookie-import.mjs';
import { readBrowser } from './browser-field.mjs';
import { alive, startOf } from './proc-start.mjs';
import { readMarkers, cleanRun, startSweep, writeMarker, watchAnswer, removeInside } from './browser-cleanup.mjs';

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
    if (!sameDir(dir, want)) return { ok: false, reason: `the Chrome on port ${port} does not run the signed-in profile folder; not attaching to it`, pid, dir };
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
export const readRecord = file => { try { const r = JSON.parse(readFileSync(file, 'utf8')); return Number.isInteger(r?.pid) ? r : null; } catch { return null; } };

// The worker's browser: Chrome for Testing on a data folder of its own, `<browser folder>/worker`, never the owner's profile or Chrome.
export const workerDir = (browser, home = homedir()) => join(resolve(expand(browser.profileDir, home), '..'), 'worker');
// The factory's own browser folder (beside the worker's data folder); downloads, run notes and cookie copies live in it, never in the owner's Chrome folder.
export const browserFolder = (browser, home = homedir()) => resolve(expand(browser.profileDir, home), '..');
export const browserTmp = (browser, home = homedir()) => { const d = join(browserFolder(browser, home), 'tmp'); try { mkdirSync(d, { recursive: true }); } catch {} return d; };
export const workerOf = (browser, home = homedir()) => ({ ...browser, profileDir: workerDir(browser, home) });
// The flags that keep it quiet: no notifications, muted sound, no sync, no extensions, no default-browser check, no session restore, no update prompt, no external app links.
export const QUIET_FLAGS = ['--mute-audio', '--disable-notifications', '--disable-sync', '--disable-extensions', '--no-default-browser-check', '--no-first-run', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble', '--disable-component-update', '--disable-background-networking', '--disable-features=ExternalProtocolDialog,MediaRouter,Translate', '--disable-external-intent-requests', '--deny-permission-prompts', '--disable-popup-blocking'];
export const browserArgs = ({ port, profileDir }, home = homedir()) => ['--headless=new', `--user-data-dir=${expand(profileDir, home)}`, debugPortFlag(port), '--remote-debugging-address=127.0.0.1', ...QUIET_FLAGS];

// Before the engine ends a process it reads that pid's command line now: its --user-data-dir must be exactly the worker's folder.
// A recorded pid alone is never enough (macOS can give an old pid to the owner's Chrome). No DevTools: a frozen browser does not answer.
const psSync = pid => { try { return String(execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })); } catch { return ''; } };
export const isWorker = (pid, dir, ps = psSync) => sameDir(parseUserDataDir(ps(pid)), dir);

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

// --- The quiet checks and the start record ------------------------------------------------------------------------------
// They touch nothing of the owner's: they only read what the system says (lsappinfo, ps).
const lsapp = async args => { try { return String((await execFileP('lsappinfo', args)).stdout); } catch { return ''; } };
const ownerChromePid = async () => {
  try {
    const out = String((await execFileP('ps', ['-axo', 'pid=,command='])).stdout);
    for (const l of out.split('\n')) { const m = /^\s*(\d+)\s+(.*)$/.exec(l); if (m && /Google Chrome\.app\/Contents\/MacOS\/Google Chrome(?: |$)/.test(m[2]) && !/--type=/.test(m[2]) && !/--user-data-dir=.*\/worker(?: |$)/.test(m[2])) return Number(m[1]); }
  } catch {}
  return null;
};
// What the owner sees before a start: the front app and the process id of his Chrome.
export async function lookBefore({ lsappinfo = lsapp, owner = ownerChromePid } = {}) {
  return { front: (await lsappinfo(['front'])).trim(), owner: await owner() };
}
// The one focus rule (start, hourly look, live test): focus is taken only when the app now in front is the worker browser or one of its
// processes. Another app in front (the owner changed apps, a system dialog) is no fault of the browser.
export const parseFrontPid = text => { const m = /"pid"\s*=\s*(\d+)/.exec(String(text ?? '')); return m ? Number(m[1]) : null; };
export async function frontPidOf(lsappinfo = lsapp) {
  const asn = (await lsappinfo(['front'])).trim();
  return asn ? parseFrontPid(await lsappinfo(['info', '-only', 'pid', asn])) : null;
}
// A process and everything below it, from `ps -axo pid=,ppid=,command=` text.
export function processTree(psText, root) {
  const kids = new Map();
  for (const line of String(psText ?? '').split('\n')) { const m = /^\s*(\d+)\s+(\d+)\s/.exec(line); if (m) kids.set(Number(m[2]), [...(kids.get(Number(m[2])) ?? []), Number(m[1])]); }
  const out = [root];
  for (const p of out) for (const k of kids.get(p) ?? []) if (!out.includes(k)) out.push(k);
  return out;
}
// true: the worker's browser is in front; false: another app is; null: the front app could not be read (no pass, no fault: the check was not made).
export const focusTaken = (front, tree) => Number.isInteger(front) ? tree.includes(front) : null;
const psAll = async () => { try { return String((await execFileP('ps', ['-axo', 'pid=,ppid=,command='])).stdout); } catch { return ''; } };
// How long a keychain question the worker browser raised may stay open before the start gives up on the browser.
export const KEYCHAIN_WAIT_MS = 10 * 60_000;
const KEYCHAIN_APP = /SecurityAgent|Keychain|coreauthd|UserNotificationCenter/i;
const keychainDialogUp = async (lsappinfo = lsapp) => { const asn = (await lsappinfo(['front'])).trim(); return !!asn && KEYCHAIN_APP.test(await lsappinfo(['info', '-only', 'name', asn])); };
// { quiet, why, checks }: every check runs, so a line names each one that failed; `why` is the first failed name ('ok' when none).
// `before` is from lookBefore (a start only); with none, the checks of focus and of the owner's Chrome are not made and stand as passed.
// The notification and sound checks read the browser's own command line: it must carry the flags that silence both (unreadable: passed).
export async function quietChecks(pid, before = null, { lsappinfo = lsapp, owner = ownerChromePid, ps = psSync, procs = psAll } = {}) {
  const asn = (await lsappinfo(['find', `pid=${pid}`])).trim().split(/\s+/)[0] ?? '';
  let dock = true, win = true;
  if (asn) {
    dock = !/"?ApplicationType"?\s*=\s*"?Foreground/i.test(await lsappinfo(['info', '-only', 'ApplicationType', asn]));
    win = !/"?visible"?\s*=\s*"?(true|yes|1)/i.test(await lsappinfo(['info', '-only', 'visible', asn]));
  }
  let taken = false, made = true;
  if (before) {
    const tree = processTree(await procs(), pid);
    taken = focusTaken(await frontPidOf(lsappinfo), tree);
    if (taken === null) taken = focusTaken(await frontPidOf(lsappinfo), tree); // look once more
    if (taken === null) { taken = false; made = false; }
  }
  const cmd = String(ps(pid) ?? '');
  const checks = [
    { name: 'no-dock-icon', ok: dock, why: 'foreground-app' },
    { name: 'no-window', ok: win, why: 'owns-a-window' },
    { name: 'no-focus-taken', ok: !taken, why: 'front-app-changed', made },
    { name: 'no-notification', ok: !cmd || cmd.includes('--disable-notifications'), why: 'notifications-on' },
    { name: 'no-sound', ok: !cmd || cmd.includes('--mute-audio'), why: 'sound-on' },
    { name: 'owner-chrome-untouched', ok: !before?.owner || (await owner()) === before.owner, why: 'owner-chrome-pid-changed' },
  ];
  const bad = checks.find(c => !c.ok);
  return { quiet: !bad, why: bad?.why ?? 'ok', checks: checks.map(({ name, ok, made }) => made === false ? { name, ok, made } : { name, ok }) };
}
export const startsFile = ({ stateDir, home = homedir(), browser } = {}) => join(stateDir ?? process.env.OF_HOME ?? dirname(recordFile(browser, home)), 'browser-starts.jsonl');
// One line for each look; never left out because a check failed. The newest 1,000 lines stay.
export function logLook(file, line, { now = Date.now, keep = 1000 } = {}) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ at: now(), machine: line.machine ?? hostname(), id: line.id ?? null, when: line.when, quiet: line.quiet, why: line.why, checks: line.checks ?? [], guard: line.guard ?? null, route: line.route ?? null, owned: line.owned ?? null })}\n`);
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (lines.length > keep) writeFileSync(file, `${lines.slice(-keep).join('\n')}\n`);
  } catch {}
}
// A look at the running worker browser (end of a run that had a tab, or the hourly check): the quiet checks, a line, and an end when one fails.
// `ends: false` leaves the run's end to the caller: the keeper answers an `end` once and forgets the pages, so the caller that makes the run's record asks it itself.
export async function lookAt(browser, when, { id = null, deps = {}, ends = true } = {}) {
  const { home = homedir(), ps = psSync, kill = process.kill.bind(process) } = deps;
  if (!browser?.app || !browser.profileDir || !Number.isInteger(browser.port)) return null;
  const w = workerOf(browser, home), r = readRecord(recordFile(browser, home));
  if (!r || !alive(r.pid) || !isWorker(r.pid, w.profileDir, ps)) return null;
  const q = await (deps.quiet ?? quietChecks)(r.pid, null, deps);
  // No keeper means no run ever had a tab: 0 tabs are left, not an unknown count.
  const owned = r.keeper ? await keeperOrder(r.keeper, 'owned', {}, deps).then(x => x.owned, () => null) : 0;
  logLook(startsFile({ ...deps, browser }), { id, when, ...q, owned }, deps);
  // The hourly look plants one change too, on the next route.
  if (when === 'hour' && r.keeper && q.quiet) {
    const g = await plantLook(browser, r.keeper, 'hour-plant', id, deps);
    if (g.guard !== 'ok') { endWorker(browser, { ...deps, kill }); throw Object.assign(down(`the write block let a planted change through (route ${g.route ?? 'none'})`), { check: 'write-block' }); }
  }
  if (when === 'run-end' && id && ends) await keeperOrder(r.keeper, 'end', { runId: id }, deps).catch(() => {});
  if (!q.quiet) { endWorker(browser, { ...deps, kill }); throw Object.assign(down(`quiet check failed: ${q.why}`), { check: q.why }); }
  return q;
}

// Ends the worker's browser (only a process whose command line shows exactly the worker's folder) and deletes the folder.
export function endWorker(browser, { home = homedir(), ps = psSync, kill = process.kill.bind(process), signal = 'SIGTERM' } = {}) {
  const file = recordFile(browser, home), r = readRecord(file), dir = workerDir(browser, home);
  if (r && alive(r.pid) && isWorker(r.pid, dir, ps)) { try { kill(r.pid, signal); } catch {} rmSync(dir, { recursive: true, force: true }); }
  endKeeper(r, ps, kill);
  if (r) rmSync(file, { force: true });
  return !!r;
}

// A hidden Chrome on another data folder inside the engine's own browser folder (the old one, before the worker folder) is ended when it
// holds the port; the folder stays. A Chrome on any other folder, or one that names no folder, is never ended. True when it is gone.
async function endOldBrowser(check, browser, { home = homedir(), kill = process.kill.bind(process), isAlive = alive, waitMs = 30_000, stepMs = 250, now = Date.now } = {}) {
  const { pid, dir } = check;
  if (!Number.isInteger(pid) || typeof dir !== 'string' || !dir) return false;
  const inside = relative(browserFolder(browser, home), resolve(dir));
  if (!inside || inside.startsWith('..') || isAbsolute(inside) || inside.split(sep)[0] === 'jobs' || sameDir(dir, browser.profileDir)) return false; // a job's own browser is its job's
  try { kill(pid, 'SIGTERM'); } catch {}
  const t0 = now();
  for (let killed = false; isAlive(pid); await sleep(stepMs)) {
    if (now() - t0 > waitMs) throw down(`the old Chrome on port ${browser.port} did not end`);
    if (!killed && now() - t0 > waitMs / 3) { try { kill(pid, 'SIGKILL'); } catch {} killed = true; }
  }
  return true;
}

// Checks the browser; starts it when the setting names `app` and nothing answers on the port. Two runs that start together
// start it once: a lock folder beside the record is taken by one, and the other waits and attaches to what the first started.
// The browser is Chrome for Testing on `<browser folder>/worker`, emptied at each start; the setting's `app` only turns the start on.
export async function ensureBrowser(browser0, deps = {}) {
  const { start = startProcess, waitMs = 30_000, stepMs = 250, home = homedir(), now = Date.now, chrome = () => chromePath(), ps = psSync, look = lookBefore, quiet = quietChecks, id = null } = deps;
  const browser = browser0?.profileDir ? workerOf(browser0, home) : browser0;
  const first = await checkBrowser(browser ?? {}, deps);
  const file = browser?.app && Number.isInteger(browser.port) && browser.profileDir ? recordFile(browser, home) : null;
  if (first.ok) { if (file) touch(file, now); return first; }
  if (file && !deps.endedOld && await endOldBrowser(first, browser, deps)) return ensureBrowser(browser0, { ...deps, endedOld: true });
  if (!file || !/^no Chrome answers on port|^nothing attachable/.test(first.reason)) return first; // a port held by another program is refused, as before
  const lock = `${file}.lock`;
  const t0 = now();
  for (;;) {
    let mine = false;
    try { mkdirSync(dirname(file), { recursive: true }); mkdirSync(lock); mine = true; } catch (e) { if (e.code !== 'EEXIST') throw down(e.message); }
    if (mine) {
      try {
        const again = await checkBrowser(browser, deps);
        if (again.ok) return again;
        if (!/^no Chrome answers on port|^nothing attachable/.test(again.reason)) return again;
        const program = chrome();
        if (!program) throw down('Chrome for Testing is not installed on this machine');
        const old = readRecord(file); if (old && alive(old.pid) && isWorker(old.pid, browser.profileDir, ps)) { try { process.kill(old.pid, 'SIGKILL'); } catch {} }
        rmSync(file, { force: true });
        rmSync(browser.profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); mkdirSync(browser.profileDir, { recursive: true }); // empty at each start
        const before = await look(deps);
        let child;
        try { child = start(program, [...browserArgs(browser, home), ...(deps.extraArgs ?? [])], home); } catch (e) { throw down(e.message); }
        writeFileSync(file, JSON.stringify({ pid: child?.pid, at: now(), used: now() }));
        let up = null, limit = t0 + waitMs, dialogSince = null;
        while (now() < limit) {
          const r = await checkBrowser(browser, deps);
          if (r.ok) { up = r; break; }
          if (child?.pid && !alive(child.pid)) break;
          // The keychain question of the worker browser itself: keep the browser open until it is answered (at most 10 minutes), so macOS saves the answer.
          if (now() - t0 > waitMs / 2 && await (deps.keychainDialog ?? keychainDialogUp)().catch(() => false)) {
            dialogSince ??= now();
            if (now() - dialogSince < KEYCHAIN_WAIT_MS) limit = Math.max(limit, now() + waitMs);
          }
          await sleep(stepMs);
        }
        if (!up) {
          rmSync(file, { force: true });
          try { if (child?.pid && isWorker(child.pid, browser.profileDir, ps)) process.kill(child.pid, 'SIGKILL'); } catch {}
          rmSync(browser.profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
          throw down(`Chrome for Testing did not answer on port ${browser.port}`);
        }
        const q = await quiet(child?.pid, before, deps);
        logLook(startsFile({ ...deps, browser, home }), { id, when: 'start', ...q, owned: 0 }, deps); // no tab has opened yet
        if (!q.quiet) { endWorker(browser, { ...deps, signal: 'SIGKILL' }); throw Object.assign(down(`quiet check failed: ${q.why}`), { check: q.why }); }
        return up;
      } finally { rmSync(lock, { recursive: true, force: true }); }
    }
    if (now() - t0 > waitMs + 5000) { rmSync(lock, { recursive: true, force: true }); throw down('another run holds the start and did not finish'); }
    await sleep(stepMs);
    const r = await checkBrowser(browser, deps);
    if (r.ok) return r;
  }
}

// --- The keeper: one process for the worker's browser, found through the record ---------------------------------------------------
// It carries no job tag, so it outlasts a job and an update restart of the engine; it ends the browser when it ends. Only a process whose
// command line shows keeper.mjs is ever ended here.
const KEEPER = join(dirname(fileURLToPath(import.meta.url)), 'keeper.mjs');
const isKeeper = (pid, ps = psSync) => /keeper\.mjs/.test(ps(pid));
function endKeeper(r, ps, kill) { const k = r?.keeper?.pid; if (k && alive(k) && isKeeper(k, ps)) { try { kill(k, 'SIGTERM'); } catch {} } }
function startKeeperProcess(args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'OF_JOB_TAG' && k !== 'OF_WATCHER'));
  const child = spawn(process.execPath, [KEEPER, JSON.stringify(args)], { detached: true, stdio: 'ignore', env });
  child.on('error', () => {}); child.unref();
  return child;
}
// The keeper of the running worker browser, started now when there is none (a browser the engine did not start has no record: null).
// `relayPort`: the port its relay must take (a job's browser that starts again); `items`: its file of the items runs made; `counts`: the file of the
// named changes sent for the job's ticket.
export async function ensureKeeper(browser, { home = homedir(), fetchImpl = fetch, ps = psSync, waitMs = 10_000, stepMs = 100, startKeeper = startKeeperProcess, kill = process.kill.bind(process), order = keeperOrder, version = KEEPER_VERSION, relayPort, items, counts } = {}) {
  const file = recordFile(browser, home), r = readRecord(file);
  if (!r || !alive(r.pid)) return null;
  if (r.keeper && alive(r.keeper.pid) && isKeeper(r.keeper.pid, ps)) {
    // A keeper of another version (it outlasts an update restart of the engine) is replaced once no run uses it. It is ended with a kill, not
    // its stop order, because that ends the browser too; the browser and its tabs stay. One that cannot say it is free is kept.
    if (r.keeper.version === version || !await isFree(r.keeper, order, fetchImpl, browserFolder(browser, home))) return r.keeper;
    try { kill(r.keeper.pid, 'SIGKILL'); } catch {}
    for (let t = 0; t < 3000 && alive(r.keeper.pid); t += stepMs) await sleep(stepMs);
    const { keeper: _old, ...rest } = readRecord(file) ?? r;
    try { writeFileSync(file, JSON.stringify(rest)); } catch {}
  }
  const http = `http://127.0.0.1:${browser.port}`;
  const ws = (await (await fetchImpl(`${http}/json/version`)).json())?.webSocketDebuggerUrl;
  if (!ws) return null;
  startKeeper({ ws, http, record: file, chromePid: r.pid, dir: workerDir(browser, home), downloads: join(browserFolder(browser, home), 'downloads'), ...(relayPort && { relayPort }), ...(items && { items }), ...(counts && { counts }) });
  for (let t = 0; t < waitMs; t += stepMs) { const k = readRecord(file)?.keeper; if (k && alive(k.pid)) return k; await sleep(stepMs); }
  throw down('its keeper did not start');
}
// True when no run uses the keeper: it says so (`busy`), or an older one with no such order owns no tab.
// The oldest keepers answer `owned` with `true`, not a list: such a keeper is free when no run has a note in the browser's `runs` folder.
async function isFree(keeper, order, fetchImpl, folder) {
  try { return (await order(keeper, 'busy', {}, { fetchImpl })).runs === 0; } catch { /* an older keeper has no such order */ }
  try {
    const { owned } = await order(keeper, 'owned', {}, { fetchImpl });
    if (Array.isArray(owned)) return owned.length === 0;
    return readMarkers(folder).length === 0;
  } catch { return false; }
}
// The route of the newest look that had one, so the next look takes the next route.
const lastRoute = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).reverse().find(l => l.route)?.route ?? null; } catch { return null; } };
// One planted look: the keeper plants one change on a page of its own and says whether it arrived. The line of the look holds `guard` and `route`.
async function plantLook(browser, keeper, when, id, deps = {}) {
  const file = startsFile({ ...deps, browser });
  const g = await keeperOrder(keeper, 'plant', { last: lastRoute(file) }, { ...deps, timeoutMs: 30_000 }).catch(e => ({ guard: 'fail', route: null, fault: `the planted look did not run: ${String(e?.message ?? e).slice(0, 120)}` }));
  logLook(file, { id, when, quiet: g.guard === 'ok', why: g.guard === 'ok' ? 'ok' : 'write-block-planted-change', guard: g.guard, route: g.route, owned: null }, deps);
  return g;
}
// A run's own tabs: the engine imports the cookies it is given (through the keeper, never through a relay) and gives the run the address
// of a relay with a key for this run only.
async function relayEnv(browser, id, { cookies, ...deps }) {
  const k = await ensureKeeper(browser, deps);
  if (!k) return null;
  const list = cookies ? await cookies() : [];
  if (list?.length) await keeperOrder(k, 'cookies', { cookies: list }, deps);
  // One planted look at the write block for each start of the browser. A change that arrived ends the browser, and no run gets a tab.
  let g = await keeperOrder(k, 'guard', {}, deps).catch(() => ({}));
  if (!g.fault && g.guard == null) g = await plantLook(browser, k, 'start', id, deps);
  if (g.fault || g.guard === 'fail') { endWorker(browser, deps); throw down(`the write block let a planted change through (route ${g.route ?? 'none'})${g.fault ? `: ${g.fault}` : ''}`); }
  if (deps.policy) await keeperOrder(k, 'policy', { runId: id, policy: deps.policy }, deps);
  await deps.beforeRegister?.(); // a browser that starts again is proven before its run can reach it
  const { cdp } = await keeperOrder(k, 'register', { runId: id, ...(deps.key && { key: deps.key }) }, deps);
  return { OF_BROWSER_CDP: cdp };
}

function touch(file, now) { const r = readRecord(file); if (r) { try { writeFileSync(file, JSON.stringify({ ...r, used: now() })); } catch {} } }
// --- Cookies for a run, and a restart of the worker's browser ---------------------------------------------------------------------
// The apps a ticket's browser block names, and the hosts the settings give them (`hosts`, else the host of `address`).
export const appsOf = body => { const r = readBrowser(body); return r.found && !r.fault && Array.isArray(r.value?.apps) ? r.value.apps : []; };
// What an agent with the browser is told of each app its ticket names: the name and the address, from the settings of the Mac it runs on.
// `open`: the job gets a browser of its own, proven signed in before its agent starts (src/job-browser.mjs); said first, only for an app with a signed-in mark.
export const appsNote = (browser, body, { open = false } = {}) => {
  const apps = appsOf(body);
  const first = open && apps.some(a => browser?.apps?.[a]?.signedIn) ? 'Your browser is open and signed in: its address is in OF_BROWSER_CDP.\n' : '';
  const lines = apps.filter(a => browser?.apps?.[a]?.address).map(a => `${a} is at ${browser.apps[a].address}`);
  return first + (lines.length ? `The apps of this ticket and where they are: ${lines.join('; ')}. Open each at its address; never ask the owner for it.\n` : '');
};
export const hostsOf = (apps, names) => [...new Set(names.flatMap(n => {
  const a = apps?.[n];
  if (!a) return [];
  if (Array.isArray(a.hosts)) return a.hosts;
  try { return [new URL(a.address).hostname]; } catch { return []; }
}))];
// The rules the keeper's guard holds one run to: every app of the settings (a change to any is refused, a local one too), the ticket's named
// changes, and the engine's own address. `body`: the ticket text with its browser block. Pure.
export function writePolicy(browser, body, ticket, { engine = [] } = {}) {
  const r = readBrowser(body);
  const block = r.found && !r.fault ? r.value : {};
  const apps = {};
  for (const [name, a] of Object.entries(browser?.apps ?? {})) {
    let hosts = Array.isArray(a?.hosts) ? a.hosts : [];
    if (!hosts.length) { try { hosts = [new URL(a.address).host]; } catch { hosts = []; } }
    apps[name] = { hosts, address: a?.address ?? null, reads: a?.reads ?? [], keepAlive: a?.keepAlive ?? [], wsReads: !!a?.wsReads, ...(a?.ownItem && { ownItem: a.ownItem }), ...(Array.isArray(a?.pretend) && { pretend: a.pretend }) };
  }
  const changes = (Array.isArray(block.changes) ? block.changes : []).filter(c => apps[c?.app]);
  return { ticket: ticket ?? null, apps, engine, changes, refusedSites: browser?.refusedSites ?? [] };
}
// The refusals the guard told to one run since the last call, each once: for the ticket's note.
export async function takeRefusals(browser, id, deps = {}) {
  const r = readRecord(recordFile(browser, deps.home ?? homedir()));
  if (!r?.keeper || !id) return [];
  return (await keeperOrder(r.keeper, 'refusals', { runId: id }, deps).catch(() => ({}))).refused ?? [];
}
// The owner's Chrome folder every cookie import reads: the setting `chromeDir`, else the macOS Chrome folder in the user's Library.
export const chromeFolder = (browser, home = homedir()) => (browser?.chromeDir ? expand(browser.chromeDir, home) : join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
// The function a run's start calls to get the cookies of its apps: it reads the owner's Chrome cookies (src/cookie-import.mjs, read only,
// one line of counts) and returns the ones of those hosts for the keeper to load. null when the block names no app with a host.
export function cookieSource(browser, names, { importer = importCookies, stateDir, home = homedir() } = {}) {
  const only = hostsOf(browser?.apps, names);
  if (!only.length) return null;
  const profileDir = chromeFolder(browser, home);
  return async () => {
    const got = [];
    await importer({ profileDir, from: browser.from, refused: browser.refusedSites ?? [], relay: { send: async (_method, params) => { got.push(params); return { success: true }; } }, only, stateDir, workerDir: workerDir(browser, home), copyDir: browserTmp(browser, home) });
    return got;
  };
}
// Why the routine check closed the browser to new runs, or null (the note is in the state folder, beside browser-starts.jsonl).
export function closedWhy(browser, deps = {}) {
  try { return JSON.parse(readFileSync(join(dirname(startsFile({ ...deps, browser })), 'browser-closed.json'), 'utf8')).why ?? null; } catch { return null; }
}
// What the routine check reads and orders, for the browser the engine started: its process list, its keeper and its quiet and planted looks.
export function healthTools(browser, { home = homedir(), stateDir, running = () => false, ...deps } = {}) {
  const rec = () => { const r = readRecord(recordFile(browser, home)); return r && alive(r.pid) ? r : null; };
  const order = (name, body) => { const k = rec()?.keeper; if (!k) return Promise.reject(new Error('no keeper')); return keeperOrder(k, name, body, deps); };
  const program = chromePath();
  return {
    list: deps.list ?? psList,
    isTesting: c => /Chrome for Testing/.test(c) || (!!program && String(c).startsWith(program)),
    tabs: async () => (rec()?.keeper ? (await order('orphans', {})).tabs : []),
    sweep: () => order('sweep', {}),
    owned: () => order('owned', {}).then(x => x.owned),
    running,
    quiet: pid => quietChecks(pid, null, deps),
    quietNow: async () => { const r = rec(); return r ? quietChecks(r.pid, null, deps) : null; },
    plant: async () => { const k = rec()?.keeper; return k ? plantLook(browser, k, 'check', null, { ...deps, stateDir, home }) : null; },
  };
}
// What a planted look opens for an app of the settings: its address and its signed-in mark. null when one is not set.
export const checkSite = a => (a?.address && a.signedIn ? { address: a.address, signedInMark: a.signedIn } : null);
// The agent environment, starting the browser when it is set to be started.
// A run with no browser need starts none: it only learns of one already running (or why there is none).
export async function startedEnv(browser, deps, { need = true } = {}) {
  // A run with no browser need gets no address of the shared browser, and no reason either: it has nothing to attach to.
  if (!need) return {};
  // The routine check (src/browser-health.mjs) closes the browser to new runs while one of its parts 3 to 6 fails: the run waits and starts again.
  const closed = deps?.ignoreClosed ? null : closedWhy(browser, deps);
  if (closed) throw down(`the hourly check closed it until it passes: ${closed}`);
  try {
    const r = await ensureBrowser(browser, deps);
    if (!r.ok) return { OF_BROWSER_ERROR: r.reason };
    // A run with an id gets a relay of its own tabs when the engine started the browser; the raw address goes to no run.
    const own = deps?.id && deps.relay !== false && browser?.app && browser.profileDir ? await relayEnv(workerOf(browser, deps?.home), deps.id, deps) : null;
    return own ?? { OF_BROWSER_CDP: r.cdpUrl };
  }
  catch (e) { if (e?.browserDown) throw e; return { OF_BROWSER_ERROR: String(e?.message ?? e) }; }
}

// Every process whose command line names the worker's folder (the browser and its helpers), never this one.
const psList = () => { try { return String(execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })).split('\n').map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: Number(m[1]), command: m[2] })); } catch { return []; } };
export const endWaitMs = 5000;
// Waits (by state, not by a fixed sleep) until none of `pids` is alive, up to `limit` ms. Returns the ones still alive.
async function untilEnded(pids, limit, isAlive) {
  const end = Date.now() + limit;
  for (;;) {
    const left = pids.filter(p => isAlive(p));
    if (!left.length || Date.now() >= end) return left;
    await sleep(25);
  }
}
// SIGTERM, wait up to the limit, then SIGKILL what is left and wait again. Only the browser's pid and processes that name the folder.
async function endProcesses(pid, dir, { kill, list, isAlive, limit }) {
  const mine = () => [...new Set([...(pid ? [pid] : []), ...list().filter(p => p.pid !== process.pid && sameDir(parseUserDataDir(p.command), dir)).map(p => p.pid)])].filter(p => isAlive(p));
  const first = mine();
  if (pid && isAlive(pid)) { try { kill(pid, 'SIGTERM'); } catch {} }
  if (!(await untilEnded(first, limit, isAlive)).length && !mine().length) return;
  for (const p of mine()) { try { kill(p, 'SIGKILL'); } catch {} }
  await untilEnded(mine(), limit, isAlive);
}
// Deletes the worker's folder; a folder that stays is recorded (the cause and the last part of its path) and answered with false.
function removeWorkerDir(browser, deps, dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return true; }
  catch (e) { logLook(startsFile({ ...deps, browser }), { when: 'reap', quiet: false, why: `folder not deleted: ${e?.code ?? 'error'} ${basename(dir)}` }); return false; }
}

// Ends the browser the engine started, once unused for `idle` ms (or at once with `force`, when the engine stops). A browser with no record is
// not ours and is never ended. The folder goes only after the browser and every process that names it have ended. Returns true when one was ended
// and its folder deleted; a folder that cannot be deleted keeps the record, is recorded, and is tried again at the next check.
export async function reapBrowser(browser, { force = false, idle = idleMs, home = homedir(), now = Date.now, kill = process.kill.bind(process), ps = psSync, list = psList, isAlive = alive, ...rest } = {}) {
  if (!browser?.app || !browser.profileDir || !Number.isInteger(browser.port)) return false;
  const file = recordFile(browser, home), r = readRecord(file), dir = workerDir(browser, home);
  if (!r) return false;
  const limit = Number.isFinite(browser.endWaitMs) ? browser.endWaitMs : endWaitMs;
  const deps = { home, ...rest }, how = { kill, list, isAlive, limit };
  if (!isAlive(r.pid)) {
    endKeeper(r, ps, kill);
    await endProcesses(null, dir, how); // its helpers may still run
    if (removeWorkerDir(browser, deps, dir)) rmSync(file, { force: true });
    return false;
  }
  if (!force && now() - (r.used ?? r.at) < idle) return false;
  // A pid that no longer shows the worker's folder is not ours: the record goes, nothing is ended.
  if (!isWorker(r.pid, dir, ps)) { rmSync(file, { force: true }); return false; }
  endKeeper(r, ps, kill);
  await endProcesses(r.pid, dir, how);
  if (!removeWorkerDir(browser, deps, dir)) return false;
  rmSync(file, { force: true });
  return true;
}

// Ends a browser and its keeper at once, at a job's end or before it starts again: the keeper with SIGKILL (a frozen one hears nothing else),
// only when its command line names this folder, and the browser only when its --user-data-dir proves it ours. The folders are the caller's.
export async function endNow(browser, { home = homedir(), ps = psSync, kill = process.kill.bind(process), list = psList, isAlive = alive, limit = endWaitMs } = {}) {
  const file = recordFile(browser, home), r = readRecord(file), dir = workerDir(browser, home), k = r?.keeper?.pid;
  if (k && isAlive(k) && isKeeper(k, ps) && String(ps(k)).includes(dir)) { try { kill(k, 'SIGKILL'); } catch {} await untilEnded([k], limit, isAlive); }
  await endProcesses(r && isAlive(r.pid) && isWorker(r.pid, dir, ps) ? r.pid : null, dir, { kill, list, isAlive, limit });
  rmSync(file, { force: true });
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
  const check = await checkBrowser(workerOf(browser, home), { ...deps, fetchImpl, home, timeoutMs, command: async (...a) => { const info = await command(...a); pid = info?.processInfo?.find(p => p.type === 'browser')?.id; return info; } });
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

// --- A run's end, the next engine start, and a browser that stops answering ---------------------------------------------------------
// The apps of the run's block and the hosts the settings give them, as the marker keeps them; `info` is { run, ticket, apps }.
export const noteRun = (browser, info, { home = homedir(), now = Date.now } = {}) => { if (browser?.app && browser.profileDir && info?.run) writeMarker(browserFolder(browser, home), { ...info, at: now(), started: true }); };
export const orderOf = (browser, home, deps) => async (name, body) => {
  const r = readRecord(recordFile(browser, home));
  if (!r?.keeper || !alive(r.pid)) throw new Error('no keeper');
  return keeperOrder(r.keeper, name, body, deps);
};
// When a run ends, stops, fails or is cancelled: close its tabs, delete its downloads, write one line for each app of its block.
export async function cleanupRun(browser, info, { home = homedir(), stateDir, now = Date.now, ...deps } = {}) {
  if (!browser?.app || !browser.profileDir) return [];
  return cleanRun({ browserDir: browserFolder(browser, home), stateDir: stateDir ?? process.env.OF_HOME ?? browserFolder(browser, home), run: info.run, ticket: info.ticket, apps: info.apps ?? [], hostsOf: n => hostsOf(browser.apps, [n]), started: info.started !== false, end: info.end ?? 'end', order: orderOf(browser, home, deps), now, machine: info.machine, keys: info.keys });
}
// --- The folders of the jobs' own browsers (src/job-browser.mjs) ------------------------------------------------------------------------
export const jobsDir = (browser, home) => join(browserFolder(browser, home), 'jobs');
export const safeRun = run => String(run).replace(/[^\w.-]/g, '_').replace(/^\.+/, '_').slice(0, 80) || '_';
// The settings of one job's browser: a data folder of its own under jobs/, and its own port.
export function jobBrowser(browser, run, { port, home = homedir() } = {}) {
  return { ...browser, profileDir: join(jobsDir(browser, home), safeRun(run), 'worker'), port };
}
export const sameProcess = (pid, born) => alive(pid) && (!born || (startOf(pid) ?? born) === born); // a number used again is another process
export const jobHostFile = folder => join(folder, 'host.json'); // which process started the job's browser
const hostOfJob = folder => { try { return JSON.parse(readFileSync(jobHostFile(folder), 'utf8')); } catch { return null; } };
const ageOf = (path, now) => { try { return now - statSync(path).mtimeMs; } catch { return 0; } };
// An item a job's run made on a live app and did not remove outlives the job's folder: its record waits in `own-left/` for the next job,
// whose browser removes it (src/own-item.mjs).
export function keepItems(browser, home, folder) {
  try {
    const file = join(folder, 'own-items.json'), left = join(browserFolder(browser, home), 'own-left');
    if (!JSON.parse(readFileSync(file, 'utf8')).length) return;
    mkdirSync(left, { recursive: true });
    renameSync(file, join(left, `${basename(folder)}-${Date.now()}.json`));
  } catch { /* no item was made */ }
}
// Moves the waiting records into a new job's folder (a rename, so one job takes each); returns how many items it got.
export function takeItems(browser, home, folder) {
  const left = join(browserFolder(browser, home), 'own-left'), items = [];
  let names; try { names = readdirSync(left); } catch { return 0; }
  for (const name of names) { try { const mine = join(folder, `left-${name}`); renameSync(join(left, name), mine); items.push(...JSON.parse(readFileSync(mine, 'utf8'))); } catch {} }
  if (items.length) writeFileSync(join(folder, 'own-items.json'), JSON.stringify(items), { mode: 0o600 });
  return items.length;
}
// Ends and deletes the browser of every job whose process is gone (a crash of a job, of the engine or of the receiver), also while its run is
// still open: nothing else can finish it. Its run lines are written first. A folder whose process is alive is left: an older receiver may still run its job.
export async function sweepJobBrowsers(browser, { stateDir, home = homedir(), now = Date.now, ...deps } = {}) {
  if (!browser?.app || !browser.profileDir) return [];
  const root = jobsDir(browser, home);
  let names; try { names = readdirSync(root); } catch { return []; }
  const done = [];
  for (const name of names) {
    const folder = join(root, name), host = hostOfJob(folder);
    // With no host file yet, a young folder is a job that is just starting.
    if (host ? sameProcess(host.pid, host.born) : ageOf(folder, now()) < 60_000) continue;
    const job = jobBrowser(browser, name, { port: host?.port, home });
    done.push(...await startSweep({ browserDir: folder, stateDir: stateDir ?? process.env.OF_HOME ?? browserFolder(browser, home), order: orderOf(job, home, deps), now, hostsOfApp: () => n => hostsOf(browser.apps, [n]) }));
    await endNow(job, { home, ...deps });
    keepItems(browser, home, folder);
    removeInside(root, folder);
  }
  return done;
}
// At engine start: finish the clean-up of runs that were killed, delete the downloads and cookie copies nothing uses, and end a browser whose
// keeper is gone (its data folder with it). `running` is the set of run ids the engine still holds.
export async function startupCleanup(browser, { running = new Set(), home = homedir(), stateDir, now = Date.now, ...deps } = {}) {
  if (!browser?.app || !browser.profileDir || !Number.isInteger(browser.port)) return [];
  const jobs = await sweepJobBrowsers(browser, { home, stateDir, now, ...deps }); // the browsers of jobs whose process died
  const r = readRecord(recordFile(browser, home));
  if (r && alive(r.pid) && !(r.keeper && alive(r.keeper.pid))) await reapBrowser(browser, { force: true, home, ...deps }); // no keeper: nobody watches this browser
  const folder = browserFolder(browser, home), live = readRecord(recordFile(browser, home));
  if (!live) removeInside(folder, workerDir(browser, home)); // a data folder no running browser uses
  const order = async (name, body) => { if (!live?.keeper) throw new Error('no keeper'); return keeperOrder(live.keeper, name, body, deps); };
  return [...jobs, ...await startSweep({ browserDir: folder, stateDir: stateDir ?? process.env.OF_HOME ?? folder, running, order, now, tmpRoot: join(folder, 'tmp'), hostsOfApp: m => n => hostsOf(browser.apps, [n]) })];
}
// Each minute: tabs with no running run are closed; a browser that does not answer for 60 seconds is ended (its data folder with it), and
// the next start begins it again. A job's own browser is watched by its job (src/job-browser.mjs).
export async function watchBrowser(browser, state = {}, { home = homedir(), now = Date.now, fetchImpl = fetch, frozenMs = 60_000, ...deps } = {}) {
  if (!browser?.app || !browser.profileDir || !Number.isInteger(browser.port)) return 'none';
  const r = readRecord(recordFile(browser, home));
  if (!r || !alive(r.pid)) { state.last = null; return 'none'; }
  const v = await watchAnswer(state, { now, frozenMs, ask: async () => { const res = await fetchImpl(`http://127.0.0.1:${browser.port}/json/version`, { signal: AbortSignal.timeout(5000) }); if (!res.ok) throw new Error('no answer'); } });
  if (v === 'frozen') { endWorker(browser, { home, signal: 'SIGKILL', ...deps }); state.last = null; return 'restarted'; }
  if (v === 'ok' && r.keeper) await orderOf(browser, home, deps)('sweep').catch(() => {});
  return v;
}
