// The browser part of a job on a second Mac (cell/receiver/index.mjs). It uses the code of the engine's Mac and writes none of its own: the sign-in
// check (src/sign-in.mjs, local: it asks nobody), the cookie import from the owner's Chrome on this Mac (cookieSource), the start of the worker browser
// and its quiet checks (startedEnv), the write block (writePolicy), the tabs of the run and the clean-up (noteRun, cleanupRun).
// A site that is signed out here, a keychain approval that is missing, or a browser that is down gives { ok: false, code, app, reason }: the job is
// refused, the run goes to the engine's Mac, and no one is asked. Cookies of this Mac never leave it.
import { createGate } from './sign-in.mjs';
import { browserLoad, browserReimport, browserGoogle } from './sign-in-live.mjs';
import { appsOf, appsNote, cookieSource, writePolicy, startedEnv, noteRun, cleanupRun, healthTools, lookAt } from './signed-in-browser.mjs';
import { runHealth, healthLine } from './browser-health.mjs';
import { importState } from './cookie-import.mjs';
import { looksOfRun } from './browser-place.mjs';

/** @public read by cell/receiver/sheet.mjs, which loads this file by the path in CELL_BROWSER_MODULE */
export { browserReady } from './browser-ready.mjs';
export const REFUSALS = { 'signed-out': 'browser-signed-out', keychain: 'browser-keychain', down: 'browser-down', 'import-failed': 'browser-down' };

// The runs this Mac's browser serves now: the routine check leaves their tabs and download folders alone.
const OPEN = new Set();

// request: { run, ticket, body, machine } sent with the job. browser: the settings of the Mac (adapters.agent.browser). deps stand for the Mac in a test.
export async function startBrowserJob({ browser: own, request, stateDir, deps = {} }) {
  const { run, ticket = null, body = '', machine = 'other Mac', apps: sent = null } = request ?? {};
  // The apps of the job that this Mac's settings lack come with it (src/browser-place.mjs); an app both hold is this Mac's own.
  const browser = own && sent && typeof sent === 'object' ? { ...own, apps: { ...sent, ...own.apps } } : own;
  if (!browser?.app || !run) return { ok: false, code: 'browser-down', reason: 'no worker browser is set up on this Mac' };
  const names = appsOf(body).filter(a => browser.apps?.[a]?.signedIn);
  const gate = (deps.gate ?? createGate)({
    apps: browser.apps, dir: stateDir, local: true,
    load: app => (deps.load ?? browserLoad)(browser, app),
    reimport: app => (deps.reimport ?? ((b, a) => browserReimport(b, a, { stateDir })))(browser, app),
    mac: machine, google: app => (deps.google ?? ((b, a) => browserGoogle(b, a, { stateDir })))(browser, app),
    alarm: deps.alarm,
  });
  for (const app of names) {
    const r = await gate.before(app, ticket);
    if (!r.go) return { ok: false, code: REFUSALS[r.why] ?? 'browser-down', app, reason: `${app} is not usable on this Mac (${r.why})` };
  }
  const cookies = (deps.cookieSource ?? cookieSource)(browser, names, { stateDir });
  const policy = (deps.writePolicy ?? writePolicy)(browser, body, ticket, {});
  let env;
  try { env = await (deps.startedEnv ?? startedEnv)(browser, { id: run, stateDir, ...(cookies && { cookies }), ...(policy && { policy }) }, { need: true }); }
  catch (e) { return { ok: false, code: 'browser-down', reason: String(e?.message ?? e).slice(0, 200) }; }
  if (env?.OF_BROWSER_ERROR) return { ok: false, code: 'browser-down', reason: String(env.OF_BROWSER_ERROR).slice(0, 200) };
  const info = { run, ticket, apps: names };
  OPEN.add(run);
  (deps.noteRun ?? noteRun)(browser, info);
  // keys: whether the job got keys (the receiver gives each job the keys of its own vault). Returns the lines written for the engine's Mac: the run lines and the start looks of this job.
  return { ok: true, env, note: appsNote(browser, body), finish: async ({ keys = false } = {}) => {
    // The run's one look with the quiet checks, before its tabs end: the keeper answers `end` once, so cleanupRun asks it (ends: false). A failed check is already in the line.
    await (deps.lookAt ?? lookAt)(browser, 'run-end', { id: run, deps: { stateDir }, ends: false }).catch(() => {});
    const lines = await (deps.cleanupRun ?? cleanupRun)(browser, { ...info, machine, keys: !!keys }, { stateDir }).catch(() => []);
    OPEN.delete(run);
    return [...lines, ...looksOfRun(stateDir, run)]; // the start lines of this job too, so the engine's file holds them
  } };
}

// What a Mac with `browser` in its settings does by itself, so no one imports or checks by hand: at the start one import of the owner's cookies when none
// has run here, then the engine's routine check (src/browser-health.mjs) and the same check each hour. Its files are the ones browserReady reads, so the
// sheet says the browser works after the first start, with no job sent. A check that fails is in `browser-closed.json` or `browser-health.json`, and the
// sheet gives the reason in `lacks`. deps stand for the Mac in a test: importer, platform, home, now, every, tools, log.
export function keepBrowser({ browser, stateDir, deps = {}, log = () => {} }) {
  if (!browser?.app || !stateDir) return null;
  const every = deps.every ?? 60 * 60_000;
  const check = () => runHealth({ browser, stateDir, ...(deps.platform && { platform: deps.platform }), ...(deps.home && { home: deps.home }), ...(deps.now && { now: deps.now }), ...(deps.tools ?? healthTools(browser, { stateDir, ...(deps.home && { home: deps.home }), running: id => OPEN.has(id) })), onAlarm: a => log(a.text), log: () => {} })
    .then(r => { for (const l of healthLine(r)) log(`browser check: ${l}`); return r; }, e => { log(`browser check: ${e?.message ?? e}`); return null; });
  const first = (async () => {
    if (!importState(stateDir)) {
      try { await (cookieSource(browser, Object.keys(browser.apps ?? {}), { stateDir, ...(deps.importer && { importer: deps.importer }), ...(deps.home && { home: deps.home }) }) ?? (async () => {}))(); }
      catch (e) { log(`browser import: ${e?.message ?? e}`); }
    }
    return check();
  })();
  let busy = false;
  const timer = setInterval(() => { if (!busy) { busy = true; check().finally(() => { busy = false; }); } }, every);
  timer.unref?.();
  return { first, stop: () => clearInterval(timer) };
}
