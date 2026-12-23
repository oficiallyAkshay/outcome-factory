// A Chrome the owner signed in to once, kept running on its own profile folder and a fixed debugging port. A session
// with a screen task behind a sign-in attaches to it, so no agent ever types a password. Set in the config as
// `adapters.agent.browser: { "port": <n>, "profileDir": "<folder>" }` (private config only; the folder is the owner's).
// The probe never trusts the port alone: it asks the Chrome behind the port which process it is, reads that process's
// --user-data-dir, and refuses unless the folder is exactly the configured one (another Chrome on that port is another person's).
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const execFileP = promisify(execFileCb);
export const expand = (p, home = homedir()) => resolve(String(p).replace(/^~(?=\/|$)/, home));
const sameDir = (a, b) => typeof a === 'string' && a.length > 0 && resolve(a) === resolve(b);

// The one reason a machine with no browser setting gives: the run's OF_BROWSER_ERROR, `doctor` and `browser` all say these words, so
// an agent stopped by it can tell a missing setting from a browser that is down. The engine starts no browser and sets nothing.
export const NO_BROWSER = 'no signed-in browser is set up on this machine (the owner sets adapters.agent.browser and starts its Chrome)';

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
  return REASON.exec(all)?.[0].toLowerCase() ?? null;
}

// A blocked answer from a run on another machine that is about a missing signed-in browser or a sign-in page: the engine runs the
// step again on its own machine and asks nobody. Any other blocked answer is a question as before.
const MISSING = /signed[- ]in (chrome|browser|profile)|sign-?in page|OF_BROWSER_(CDP|ERROR)|browser[^.]{0,40}(is |was )?not (set up|available|attached)|no browser (is )?(set up|available)/i;
export function needsEngineBrowser(r = {}) {
  if (r.status !== 'blocked') return false;
  const all = [r.result, r.body, r.suggestion, ...[].concat(r.evidence ?? [])].map(x => (typeof x === 'string' ? x : JSON.stringify(x ?? ''))).join('\n');
  return browserCause({ text: all }) !== null || MISSING.test(all.replace(/\s+/g, ' '));
}
