// The browser part of a job on a second Mac (cell/receiver/index.mjs). It uses the code of the engine's Mac and writes none of its own: the job's own
// browser (src/job-browser.mjs), proven signed in with the cookies of the owner's Chrome on this Mac, the write block, and the clean-up.
// A site that is signed out here, a keychain approval that is missing, or a browser that is down gives { ok: false, code, app, reason }: the job is
// refused, the run goes to the engine's Mac, and no one is asked. Cookies of this Mac never leave it.
import { openJobBrowser, sweepJobBrowsers } from './job-browser.mjs';
import { cookieSource, healthTools } from './signed-in-browser.mjs';
import { runHealth, healthLine } from './browser-health.mjs';
import { importState } from './cookie-import.mjs';
import { looksOfRun } from './browser-place.mjs';

/** @public read by cell/receiver/sheet.mjs, which loads this file by the path in CELL_BROWSER_MODULE */
export { browserReady } from './browser-ready.mjs';
// The runs this Mac's browsers serve now: the routine check leaves theirs alone.
const OPEN = new Set();

// request: { run, ticket, body, machine } sent with the job. browser: the settings of the Mac (adapters.agent.browser). deps stand for the Mac in a test.
// The job gets a browser of its own, proven signed in (src/job-browser.mjs), as a run of the engine's Mac does.
export async function startBrowserJob({ browser: own, request, stateDir, signal, deps = {} }) {
  const { run, ticket = null, body = '', machine = 'other Mac', apps: sent = null } = request ?? {};
  // The apps of the job that this Mac's settings lack come with it (src/browser-place.mjs); an app both hold is this Mac's own.
  const browser = own && sent && typeof sent === 'object' ? { ...own, apps: { ...sent, ...own.apps } } : own;
  if (!browser?.app || !run) return { ok: false, code: 'browser-down', reason: 'no worker browser is set up on this Mac' };
  const job = await openJobBrowser({ browser, body, run, ticket, stateDir, machine, alarm: deps.alarm, signal, deps });
  if (!job.ok) return job;
  OPEN.add(run);
  // keys: whether the job got keys (the receiver gives each job the keys of its own vault). Returns the lines written for the engine's Mac: the run lines and the start looks of this job.
  return { ok: true, env: job.env, note: job.note, finish: async ({ keys = false } = {}) => {
    const lines = await job.finish({ keys });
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
  // The browsers of jobs whose receiver died are ended and deleted; an older receiver's jobs are left to it.
  const sweep = () => sweepJobBrowsers(browser, { stateDir, ...(deps.home && { home: deps.home }) }).catch(e => log(`browser sweep: ${e?.message ?? e}`));
  const first = (async () => {
    await sweep();
    if (!importState(stateDir)) {
      try { await (cookieSource(browser, Object.keys(browser.apps ?? {}), { stateDir, ...(deps.importer && { importer: deps.importer }), ...(deps.home && { home: deps.home }) }) ?? (async () => {}))(); }
      catch (e) { log(`browser import: ${e?.message ?? e}`); }
    }
    return check();
  })();
  let busy = false;
  const timer = setInterval(() => { if (!busy) { busy = true; sweep().then(check).finally(() => { busy = false; }); } }, every);
  timer.unref?.();
  return { first, stop: () => clearInterval(timer) };
}
