// The browser part of a job on a second Mac (cell/receiver/index.mjs). It uses the code of the engine's Mac and writes none of its own: the sign-in
// check (src/sign-in.mjs, local: it asks nobody), the cookie import from the owner's Chrome on this Mac (cookieSource), the start of the worker browser
// and its quiet checks (startedEnv), the write block (writePolicy), the tabs of the run and the clean-up (noteRun, cleanupRun).
// A site that is signed out here, a keychain approval that is missing, or a browser that is down gives { ok: false, code, app, reason }: the job is
// refused, the run goes to the engine's Mac, and no one is asked. Cookies of this Mac never leave it.
import { createGate } from './sign-in.mjs';
import { browserLoad, browserReimport, browserGoogle } from './sign-in-live.mjs';
import { appsOf, cookieSource, writePolicy, startedEnv, noteRun, cleanupRun } from './signed-in-browser.mjs';

export { browserReady } from './browser-ready.mjs'; // the one file a Mac's receiver loads (CELL_BROWSER_MODULE)
export const REFUSALS = { 'signed-out': 'browser-signed-out', keychain: 'browser-keychain', down: 'browser-down', 'import-failed': 'browser-down' };

// request: { run, ticket, body, machine } sent with the job. browser: the settings of the Mac (adapters.agent.browser). deps stand for the Mac in a test.
export async function startBrowserJob({ browser, request, stateDir, deps = {} }) {
  const { run, ticket = null, body = '', machine = 'other Mac' } = request ?? {};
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
  (deps.noteRun ?? noteRun)(browser, info);
  // keys: whether the job got keys (the receiver gives each job the keys of its own vault). Returns the lines written for the engine's Mac.
  return { ok: true, env, finish: async ({ keys = false } = {}) => (deps.cleanupRun ?? cleanupRun)(browser, { ...info, machine, keys: !!keys }, { stateDir }).catch(() => []) };
}
