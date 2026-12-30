// What is left of a run in the worker's browser, and how it is cleaned: the run's tabs and its download folder. Pure parts take their
// folders, clock and orders as arguments. Nothing here ever touches a folder outside the factory's own browser folder.
import { lstatSync, readdirSync, rmSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve, sep, dirname, join } from 'node:path';
import { sleep } from './time.mjs';

// True when `path` is inside `root` by full path and neither it nor any part between is a link.
export function insideNoLink(root, path) {
  const base = resolve(root), full = resolve(path);
  if (full === base || !full.startsWith(base + sep)) return false;
  try {
    let at = full;
    while (at !== base) { if (lstatSync(at).isSymbolicLink()) return false; at = dirname(at); }
    return true;
  } catch (e) { return e.code === 'ENOENT'; }
}
// Deletes `path` only when it is inside `root` and no link. Returns true when it is gone.
export function removeInside(root, path) {
  if (!insideNoLink(root, path)) return !existsSync(path);
  try { rmSync(resolve(path), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); return true; } catch { return false; }
}
// The names of the files under `path` (full paths), [] when it is not there.
export function filesIn(root, path) {
  const out = [];
  const walk = d => { let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = join(d, e.name); e.isDirectory() ? walk(p) : out.push(p); } };
  if (insideNoLink(root, path)) walk(path);
  return out.length;
}

// The keeper's note of the pages a run's tabs loaded: host -> url of its newest page.
export function seenOf(seen, runId, url) {
  let host; try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) return; host = u.hostname; } catch { return; }
  (seen.get(runId) ?? seen.set(runId, new Map()).get(runId)).set(host, url);
}
const SIGN_IN = /\/(?:log-?in|sign-?in|signin|auth|sso|accounts?)(?:[/?#.]|$)/i;
// For one app of the run's block: true when the run loaded a page of it that shows the signed-in mark (here: a page that is no sign-in
// page), false when it reached the app and never saw the mark, null when its agent never started or it sent the app no request.
export function openedOf({ started, hosts, urls = [] }) {
  if (!started) return null;
  const seen = urls.filter(u => { try { return hosts.includes(new URL(u).hostname); } catch { return false; } });
  if (!seen.length) return null;
  return seen.some(u => { try { return !SIGN_IN.test(new URL(u).pathname); } catch { return false; } });
}

export const runsFile = stateDir => join(stateDir, 'browser-runs.jsonl');
// One line for each app of the run's block, written after the clean-up with what the look afterwards found. The newest `keep` lines stay.
// machine: the name the engine gives the place the run was on; keys: whether the job got keys.
// True when the file already holds a measured end record (tabsLeft read) for this run and app: a second end of the run adds nothing.
export function hasMeasured(file, run, app) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).some(x => { try { const l = JSON.parse(x); return l.run === run && (l.app ?? null) === (app ?? null) && l.tabsLeft != null; } catch { return false; } });
  } catch { return false; }
}
export function writeRunLines(file, { run, ticket = null, apps, hostsOf, started, urls, tabsLeft, filesLeft, end, machine, keys }, { now = Date.now, keep = 5000 } = {}) {
  const lines = (apps.length ? apps : [null]).map(app => ({ at: now(), run, ticket, app, opened: app == null ? null : openedOf({ started, hosts: hostsOf(app), urls }), asked: false, tabsLeft, filesLeft, end, ...(machine !== undefined && { machine }), ...(keys !== undefined && { keys }) }));
  const fresh = lines.filter(l => !hasMeasured(file, run, l.app));
  if (!fresh.length) return lines;
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, fresh.map(l => `${JSON.stringify(l)}\n`).join(''));
    const all = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    if (all.length > keep) writeFileSync(file, `${all.slice(-keep).join('\n')}\n`);
  } catch {}
  return lines;
}

// The note of a run that holds the browser: written at its start, deleted once its line is written. A run killed in the middle leaves it,
// and the next engine start finishes the clean-up from it.
export const markerFile = (browserDir, run) => join(browserDir, 'runs', `${String(run).replace(/[^\w.-]/g, '_')}.json`);
export function writeMarker(browserDir, info) { try { mkdirSync(join(browserDir, 'runs'), { recursive: true }); writeFileSync(markerFile(browserDir, info.run), JSON.stringify(info)); } catch {} }
export function readMarkers(browserDir) {
  try { return readdirSync(join(browserDir, 'runs')).flatMap(f => { try { const m = JSON.parse(readFileSync(join(browserDir, 'runs', f), 'utf8')); return m?.run ? [m] : []; } catch { return []; } }); } catch { return []; }
}

// One run's clean-up: the keeper closes its tabs and deletes its downloads (`order('end')`), the marker goes, and one line for each app says
// what is left. The end order is tried `tries` times. A keeper that still cannot be asked measured nothing: no line is written and the
// marker stays, so the next sweep closes the tabs, measures and writes the one line. Returns [] then.
export async function cleanRun({ browserDir, stateDir, run, ticket = null, apps = [], hostsOf = () => [], started = true, end, order, now, machine, keys, tries = 3, waitMs = 200 }) {
  let r = null;
  for (let i = 0; i < tries && !r; i++) {
    try { r = await order('end', { runId: run }); } catch {}
    if (!r && i < tries - 1) await sleep(waitMs);
  }
  const downloads = join(browserDir, 'downloads');
  removeInside(downloads, join(downloads, String(run)));
  if (!r) return [];
  const lines = writeRunLines(runsFile(stateDir), { run, ticket, apps, hostsOf, started, urls: r.urls ?? [], tabsLeft: r.tabsLeft, filesLeft: filesIn(downloads, join(downloads, String(run))), end, machine, keys }, { now });
  removeInside(join(browserDir, 'runs'), markerFile(browserDir, run));
  return lines;
}

// At engine start: finish what a killed run left. Each marker of a run that is not running gets its clean-up and its line; download
// folders of runs that are not running go; so do leftover temporary copies of the cookie file (`tmpRoot`/of-cookies-*).
export async function startSweep({ browserDir, stateDir, running = new Set(), order, now, tmpRoot = null, hostsOfApp = () => () => [] }) {
  const done = [];
  for (const m of readMarkers(browserDir)) {
    if (running.has(m.run)) continue;
    await cleanRun({ browserDir, stateDir, run: m.run, ticket: m.ticket, apps: m.apps ?? [], hostsOf: hostsOfApp(m), started: m.started !== false, end: 'crash', order, now });
    done.push(m.run);
  }
  const downloads = join(browserDir, 'downloads');
  try { for (const e of readdirSync(downloads)) if (e !== '.incoming' && !running.has(e)) removeInside(downloads, join(downloads, e)); } catch {}
  if (tmpRoot) { try { for (const e of readdirSync(tmpRoot)) if (/^of-cookies-/.test(e)) removeInside(tmpRoot, join(tmpRoot, e)); } catch {} }
  return done;
}

// A worker browser that has not answered for `frozenMs`: the state carries when it last answered. Returns 'ok', 'wait' or 'frozen'.
export async function watchAnswer(state, { ask, now = Date.now, frozenMs = 60_000 }) {
  try { await ask(); state.last = now(); return 'ok'; } catch {}
  state.last ??= now();
  return now() - state.last >= frozenMs ? 'frozen' : 'wait';
}
