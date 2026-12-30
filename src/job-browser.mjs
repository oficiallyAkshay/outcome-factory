// The browser of one job: its own Chrome for Testing, data folder, port, keeper and relay, started and proven signed in by code, brought back
// at the same address when it dies, and ended with the job (docs/reference/browser.md). A job's settings are a copy of the Mac's with the data
// folder `<browser folder>/jobs/<run>/worker` and a free port, so every function of the shared browser works on that copy and touches only
// that job's browser. Both Macs use this: adapters/agent/cli.mjs and src/receiver-browser.mjs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, readlinkSync, symlinkSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appsOf, appsNote, cookieSource, writePolicy, startedEnv, noteRun, cleanupRun, lookAt, endNow, recordFile, readRecord, startsFile, logLook, browserFolder, jobsDir, jobBrowser, safeRun, jobHostFile, sameProcess, keepItems, takeItems, orderOf } from './signed-in-browser.mjs';
import { createGate, triedText } from './sign-in.mjs';
import * as live from './sign-in-live.mjs';
import { removeInside, watchAnswer } from './browser-cleanup.mjs';
import { keeperOrder } from './keeper.mjs';
import { alive, startOf } from './proc-start.mjs';
import { sleep } from './time.mjs';
import { tmpRoot } from '../adapters/agent/run-tmp.mjs';

export { jobBrowser, sweepJobBrowsers } from './signed-in-browser.mjs'; // the folders of the jobs and their sweep are there, so that file imports nothing of this one
export const JOB_BROWSERS = 3; // on one machine at once
export const PLACE_WAIT_MS = 10 * 60_000;
export const RESTARTS = 5; // that worked, in one job
export const SIGN_IN_REFUSALS = 2; // of restarts in one job, then none: each proof of a signed-out app tries the sign-ins again
export const RETRY_WAIT_MS = [5_000, 15_000, 30_000, 60_000]; // after each failed try in a row; the last for every one after it
const REFUSALS = { 'signed-out': 'browser-signed-out', keychain: 'browser-keychain', down: 'browser-down', 'import-failed': 'browser-down' };
const WHY = { 'signed-out': 'it is still signed out', keychain: 'the keychain did not give the key to the cookies', down: 'its check page did not load', 'import-failed': 'the cookie import failed' };

// --- The places: at most JOB_BROWSERS job browsers on a machine ----------------------------------------------------------------------
// A place is a symbolic link <place>.<turn> whose text is its holder, "<process id> <its start time>", or "free" (the scheme of
// adapters/agent/browser-turn.mjs). Making a link is atomic and never replaces one, so one job wins each turn; a holder that is gone
// (also after kill -9) frees its place by itself.
const linkText = file => { try { return readlinkSync(file); } catch { return null; } };
const held = text => { if (text === 'free') return false; if (text == null) return true; const [pid, ...born] = text.split(' '); return sameProcess(Number(pid), born.join(' ')); };

// Resolves the function that gives the place back, or null when none came free in `waitMs` (or the run was stopped).
export async function takePlace({ dir = join(tmpRoot(), 'job-browsers'), places = JOB_BROWSERS, waitMs = PLACE_WAIT_MS, stepMs = 1000, signal } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const me = `${process.pid} ${startOf(process.pid) ?? ''}`;
  const turns = i => readdirSync(dir).flatMap(f => { const [p, n] = f.split('.').map(Number); return p === i ? [n] : []; });
  const at = (i, n) => join(dir, `${i}.${n}`);
  for (const end = Date.now() + waitMs; ;) {
    for (let i = 1; i <= places; i++) {
      const all = turns(i), top = Math.max(0, ...all), mine = top + 1;
      if (top && held(linkText(at(i, top)))) continue;
      try { symlinkSync(me, at(i, mine)); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      if (Math.max(...turns(i)) > mine) { rmSync(at(i, mine), { force: true }); continue; }
      for (const n of all) if (n < mine - 3) rmSync(at(i, n), { force: true });
      return () => { try { symlinkSync('free', at(i, mine + 1)); } catch { /* given back already */ } };
    }
    if (Date.now() >= end || signal?.aborted) return null;
    await sleep(stepMs);
  }
}

// --- The folder of a job -------------------------------------------------------------------------------------------------------------
// A folder no other job holds: two calls of one run at once get one each.
function claim(browser, run, home) {
  mkdirSync(jobsDir(browser, home), { recursive: true });
  for (let n = 1; ; n++) {
    const name = n === 1 ? safeRun(run) : `${safeRun(run)}-${n}`;
    try { mkdirSync(join(jobsDir(browser, home), name)); return name; } catch (e) { if (e.code !== 'EEXIST' || n > 50) throw e; }
  }
}
const freePort = avoid => new Promise((ok, fail) => {
  const s = createServer();
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port === avoid ? freePort(avoid) : port)); });
});

// Why the job's browser must start again, or null: it or its keeper ended, or both have not answered for `frozenMs`.
async function ailing(job, state, { home, now, frozenMs }) {
  const r = readRecord(recordFile(job, home));
  if (!r || !alive(r.pid)) return 'the browser ended';
  if (!r.keeper || !alive(r.keeper.pid)) return 'its keeper ended';
  const ask = () => Promise.all([
    fetch(`http://127.0.0.1:${job.port}/json/version`, { signal: AbortSignal.timeout(5000) }).then(res => { if (!res.ok) throw new Error('no answer'); }),
    keeperOrder(r.keeper, 'busy', {}, { timeoutMs: 5000 }),
  ]);
  return await watchAnswer(state, { ask, ...(now && { now }), ...(frozenMs && { frozenMs }) }) === 'frozen' ? 'it stopped answering' : null;
}

// Starts the browser of one job and proves it: the cookies of the ticket's apps, the write block, the planted look, the run's tabs, then each
// app with a signed-in mark is looked at in this browser (import, Sign in with Google, 1Password). Only a proven browser is returned:
// { ok: true, env: { OF_BROWSER_CDP }, note, browser, finish } | { ok: false, code, app, reason }. `browser`: the settings of this Mac;
// `browser` of the answer: the job's. `finish({ keys, onFault })` writes the run-end look and the run lines (it resolves the latter), then ends
// the browser and deletes its folder. A `signal` that aborts stops the start: no browser is booted or proven after it. `deps` stand for the Mac in a test.
export async function openJobBrowser({ browser, request, body = request?.body ?? '', run = request?.run ?? null, ticket = request?.ticket ?? null, stateDir, machine = 'engine Mac', keys, engine = [], alarm, signal, deps = {} } = {}) {
  const home = deps.home ?? homedir();
  const refuse = (reason, code = 'browser-down', more) => ({ ok: false, code, reason: String(reason).replace(/^the signed-in browser did not start: /, '').slice(0, 600), ...more });
  if (!browser?.app || !browser.profileDir) return refuse('no worker browser is set up on this Mac');
  const release = await takePlace({ signal, ...deps.places });
  if (!release) return refuse(signal?.aborted ? 'the run was stopped while it waited for a place' : `${JOB_BROWSERS} job browsers already run on this Mac, and none ended in ${PLACE_WAIT_MS / 60_000} minutes`);
  const stopped = () => { if (signal?.aborted) throw new Error('the run was stopped while its browser started'); };

  let job = null, timer = null, busy = null, over = false, ended = false;
  const stopWatch = async () => { over = true; clearInterval(timer); await busy; };
  const end = async () => {
    await stopWatch();
    if (ended) return;
    ended = true;
    try { if (job) { await endNow(job, { home }); keepItems(browser, home, dirname(job.profileDir)); removeInside(jobsDir(browser, home), dirname(job.profileDir)); } }
    finally { release(); }
  };
  try {
    stopped();
    const name = claim(browser, run ?? `job-${randomUUID()}`, home);
    job = jobBrowser(browser, name, { port: await freePort(browser.port), home });
    const folder = dirname(job.profileDir), id = run ?? name;
    writeFileSync(jobHostFile(folder), JSON.stringify({ pid: process.pid, born: startOf(process.pid), run: id, port: job.port }));
    const apps = appsOf(body), leftItems = takeItems(browser, home, folder);
    const cookies = (deps.cookieSource ?? cookieSource)(job, apps, { stateDir, home });
    const policy = (deps.writePolicy ?? writePolicy)(browser, body, ticket, { engine });
    // The routine check closes the shared browser only: this one is proven by its own start and its own looks.
    // What the ticket has sent of its named changes is read by every job of this Mac, so `times` holds across jobs and restarts.
    const counts = join(stateDir ?? process.env.OF_HOME ?? browserFolder(browser, home), 'browser-changes', `${safeRun(ticket ?? id)}.jsonl`);
    const base = { id, stateDir, ignoreClosed: true, ...(deps.home && { home }), ...(cookies && { cookies }), ...(policy && { policy }), items: join(folder, 'own-items.json'), counts };
    const boot = async more => {
      stopped();
      const env = await (deps.startedEnv ?? startedEnv)(job, { ...base, ...more }, { need: true });
      // The browser's own port has no write block, so it goes to no run.
      if (!env?.OF_BROWSER_CDP || env.OF_BROWSER_CDP === `http://127.0.0.1:${job.port}`) throw new Error(env?.OF_BROWSER_ERROR ?? 'it gave no relay address');
      return env;
    };
    // The first app that is not proven signed in, as the refusal; null when every one is.
    const prove = async () => {
      const password = deps.password ?? (live.browserPassword && ((b, a) => live.browserPassword(b, a, { stateDir })));
      for (const app of apps.filter(a => browser.apps?.[a]?.signedIn)) {
        stopped();
        const gate = (deps.gate ?? createGate)({
          apps: browser.apps, dir: stateDir ?? folder, local: true, mac: machine, alarm,
          load: a => (deps.load ?? ((b, x) => live.browserLoad(b, x, { stateDir })))(job, a),
          reimport: a => (deps.reimport ?? ((b, x) => live.browserReimport(b, x, { stateDir })))(job, a),
          google: a => (deps.google ?? ((b, x) => live.browserGoogle(b, x, { stateDir })))(job, a),
          password: password ? a => password(job, a) : null,
        });
        const r = await gate.before(app, ticket);
        if (r.go && r.note !== 'challenge') continue;
        const why = r.go ? 'signed-out' : r.why, steps = triedText(r.tried);
        const said = r.go ? 'its page asks for a code or a captcha' : `${WHY[why] ?? why}${steps.length ? ` (${steps.join('; ')})` : ''}`;
        return refuse(`${app} is not usable on this Mac: ${said}`, REFUSALS[why] ?? 'browser-down', { app, tried: r.tried });
      }
      return null;
    };

    // The proof can replace the browser (it died, or a Google login would not come out), and the address the job holds dies with the old one:
    // only the very browser and keeper that gave the address are handed over. Once more from the start, then a refusal.
    const serving = () => {
      const r = readRecord(recordFile(job, home));
      if (!r) return 'no record'; // a stand-in of a test
      return alive(r.pid) && (!r.keeper?.pid || alive(r.keeper.pid)) ? `${r.pid} ${r.keeper?.pid} ${r.keeper?.relay}` : null;
    };
    let env;
    for (let n = 1; ; n++) {
      env = await boot();
      const was = serving(), no = await prove();
      if (no) { await end(); return no; }
      stopped();
      if (was && serving() === was) break;
      if (n === 2) throw new Error('its browser was replaced while it was proven, twice');
      await endNow(job, { home });
    }
    if (leftItems) await orderOf(job, home, {})('sweep').catch(() => {}); // what an earlier job made and could not remove
    const info = run ? { run, ticket, apps, ...(keys !== undefined && { machine, keys }) } : null;
    if (info) (deps.noteRun ?? noteRun)(job, info);

    // Looked at about once a second. A new browser takes the old relay port and key, so the address the agent holds goes on working.
    const address = env.OF_BROWSER_CDP, first = readRecord(recordFile(job, home));
    if (first?.keeper?.pid) {
      const wanted = { relayPort: first.keeper.relay, key: new URL(address).pathname.slice(1) };
      // A start that did not work is tried again after a longer wait each time (a site that is down for a while must not use the job's browser up);
      // only the restarts that worked count towards RESTARTS. A sign-in that is refused is another matter: see SIGN_IN_REFUSALS.
      const waits = deps.retryMs ?? RETRY_WAIT_MS;
      let state = {}, restarts = 0, refusals = 0, failed = 0, next = 0, lost = false;
      const look = async () => {
        if (lost && Date.now() < next) return;
        const why = lost ? 'the start before did not work' : await ailing(job, state, { home, now: deps.now, frozenMs: deps.frozenMs });
        if (!why || over) return;
        if (restarts >= RESTARTS) { clearInterval(timer); return; }
        let fault = null;
        try {
          await endNow(job, { home, limit: 1000 });
          if (over) return;
          const again = await boot({ ...wanted, beforeRegister: async () => {
            const still = await prove();
            if (!still) return;
            if (still.code !== 'browser-down') refusals++; // signed out, or the keychain
            throw new Error(still.reason);
          } });
          if (again.OF_BROWSER_CDP !== address) throw new Error('it came back at another address');
        } catch (e) { fault = String(e?.message ?? e).slice(0, 200); }
        lost = !!fault;
        if (lost) next = Date.now() + waits[Math.min(failed++, waits.length - 1)];
        else { restarts++; failed = 0; }
        state = {};
        const stop = refusals >= SIGN_IN_REFUSALS;
        if (stop) clearInterval(timer);
        logLook(startsFile({ stateDir, browser: job, home }), { id, when: 'restart', quiet: !fault, why: fault ? `${why}; not back: ${fault}${stop ? `; no more restarts after ${refusals} sign-in refusals` : ''}` : why, owned: null });
      };
      timer = setInterval(() => { busy ??= look().catch(() => {}).finally(() => { busy = null; }); }, deps.everyMs ?? 1000);
      timer.unref?.();
    }

    const finish = async ({ keys: got = keys, onFault = () => {} } = {}) => {
      await stopWatch();
      try {
        // The run's one look with the quiet checks, before its tabs end: the keeper answers `end` once, so cleanupRun asks it (ends: false).
        if (!ended) await (deps.lookAt ?? lookAt)(job, 'run-end', { id: run, deps: { stateDir }, ends: !info }).catch(onFault);
        return info ? await (deps.cleanupRun ?? cleanupRun)(job, { ...info, machine, keys: !!got }, { stateDir }).catch(() => []) : [];
      } finally { await end(); }
    };
    return { ok: true, env, note: appsNote(browser, body, { open: true }), browser: job, finish };
  } catch (e) {
    await end();
    return refuse(e?.message ?? e, 'browser-down', e?.check && { check: e.check });
  }
}
