// The routine check of the worker's hidden browser (docs/reference/browser.md): each hour, and once after an engine update or a new Chrome
// for Testing. It costs no model call and opens no page in the owner's Chrome. Everything it touches is an argument (process list, tab
// list, orders to the keeper, clock, state folder), so the cases run on fakes.
//   1 folders      no data folder of a worker browser that is not running; no cookie copy older than 10 minutes
//   2 tabs         no tab and no download folder of a run that is not running
//   3 one-browser  at most one worker browser; it is Chrome for Testing and runs the worker's data folder
//   4 quiet        the quiet checks of the start pass
//   5 write-block  the planted change stops on the next route (only when the browser runs already)
//   6 import       the newest import line: worked, no prompt, the owner's cookie file the same
// A fault of 1 or 2 is repaired and logged; a fault of 3 to 6 closes the browser to new runs until the check passes. A fault that is there
// again at the next check raises one alarm.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { browserFolder, workerDir, parseUserDataDir } from './signed-in-browser.mjs';
import { removeInside } from './browser-cleanup.mjs';
import { debugPortFlag } from './cdp-link.mjs';

export const CHECK_LIMIT_MS = 30_000, COPY_MAX_AGE_MS = 10 * 60_000, YOUNG_FOLDER_MS = 60_000, PLANT_EVERY_MS = 15 * 60_000, RECHECK_CLOSED_MS = 5 * 60_000;
export const closedFile = stateDir => join(stateDir, 'browser-closed.json');
export const healthFile = stateDir => join(stateDir, 'browser-health.json');
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const CLOSING = new Set(['one-browser', 'quiet', 'write-block', 'import']);

// Why the browser is closed to new runs, or null.
export const readClosed = stateDir => readJson(closedFile(stateDir))?.why ?? null;
const notSet = ({ browser, platform = process.platform }) => !browser?.app || !browser.profileDir || !Number.isInteger(browser.port) || platform !== 'darwin';

const ageOf = (path, now) => { try { return now - statSync(path).mtimeMs; } catch { return 0; } };
const inside = (root, dir) => { const r = relative(resolve(root), resolve(dir)); return !!r && !r.startsWith('..') && !isAbsolute(r); };
const namesDir = (command, dir) => { const d = parseUserDataDir(command); return typeof d === 'string' && d.length > 0 && resolve(d) === resolve(dir); };
// The program of a command line is a Chrome (any build): a shell or script that only names the folder is not.
export const isChromeProgram = command => { const exe = String(command ?? '').trim().split(/\s--/)[0]; return /chrom/i.test(exe.split('/').pop()); };
const entries = dir => { try { return readdirSync(dir); } catch { return []; } };

// The six parts, in order; each { n, name, ok, fixed, text }. `repair: false` only reads.
export async function checkHealth(ctx) {
  const { browser, home = homedir(), stateDir, now = Date.now, list = () => [], isTesting = () => true, tabs = async () => [], sweep = async () => ({}), running = () => false, quiet, plant, repair = true } = ctx;
  const folder = browserFolder(browser, home), worker = workerDir(browser, home), at = now();
  const procs = list();
  // The browser a job started for itself (<folder>/jobs/<run>/worker, src/job-browser.mjs) is that job's, never a second worker browser.
  const ofJob = command => inside(join(folder, 'jobs'), parseUserDataDir(command) ?? '');
  const mains = procs.filter(p => isChromeProgram(p.command) && !/--type=/.test(p.command) && !ofJob(p.command) && (inside(folder, parseUserDataDir(p.command) ?? '') || new RegExp(`${debugPortFlag(browser.port)}(?:\\s|$)`).test(p.command)));
  const parts = [], add = (n, name, ok, text = 'ok', fixed = false) => parts.push({ n, name, ok, fixed: !ok && fixed, text });

  // 1: folders
  const faults1 = [];
  for (const e of entries(folder)) {
    const dir = join(folder, e);
    if (!/^worker/.test(e) || !existsSync(dir) || procs.some(p => namesDir(p.command, dir)) || ageOf(dir, at) < YOUNG_FOLDER_MS) continue;
    faults1.push(`data folder ${e} has no running browser`);
    if (repair) removeInside(folder, dir);
  }
  const tmp = join(folder, 'tmp');
  for (const e of entries(tmp)) if (/^of-cookies-/.test(e) && ageOf(join(tmp, e), at) > COPY_MAX_AGE_MS) { faults1.push(`cookie copy ${e} is older than 10 minutes`); if (repair) removeInside(tmp, join(tmp, e)); }
  const stray = e => /^worker/.test(e) && !procs.some(p => namesDir(p.command, join(folder, e))) && ageOf(join(folder, e), at) >= YOUNG_FOLDER_MS;
  add(1, 'folders', !faults1.length, faults1.join('; ') || 'ok', repair && !entries(folder).some(stray) && !entries(tmp).some(e => /^of-cookies-/.test(e) && ageOf(join(tmp, e), at) > COPY_MAX_AGE_MS));

  // 2: tabs and download folders
  const downloads = join(folder, 'downloads');
  const orphanTabs = (await tabs()).filter(t => !running(t.run));
  const orphanDirs = entries(downloads).filter(e => e !== '.incoming' && !running(e));
  if (repair) {
    if (orphanTabs.length) await sweep();
    for (const e of orphanDirs) removeInside(downloads, join(downloads, e));
  }
  const left = repair && orphanTabs.length ? (await tabs()).filter(t => !running(t.run)).length : repair ? 0 : orphanTabs.length;
  add(2, 'tabs', !orphanTabs.length && !orphanDirs.length, `${orphanTabs.length} tab(s) and ${orphanDirs.length} download folder(s) of runs that are not running`, repair && left === 0);

  // 3: one browser, Chrome for Testing, on the worker's folder
  const why3 = [];
  if (mains.length > 1) why3.push(`${mains.length} worker browsers run`);
  for (const p of mains) {
    if (!isTesting(p.command)) why3.push(`pid ${p.pid} is not Chrome for Testing`);
    if (!namesDir(p.command, worker)) why3.push(`pid ${p.pid} is not on the worker's data folder`);
  }
  add(3, 'one-browser', !why3.length, why3.join('; ') || 'ok');

  // 4: the quiet checks of the start pass
  const pid = mains[0]?.pid;
  if (pid != null && quiet) { const q = await quiet(pid); add(4, 'quiet', !!q.quiet, q.quiet ? 'ok' : `quiet check failed: ${q.why}`); } else add(4, 'quiet', true, 'no worker browser runs');

  // 5: the write block, only on a browser that runs already
  if (pid != null && plant) { const g = await plant(); add(5, 'write-block', g?.guard === 'ok', g?.guard === 'ok' ? `stopped the planted change (route ${g.route})` : `the planted change got through or did not run (route ${g?.route ?? 'none'})`); } else add(5, 'write-block', true, 'no worker browser runs');

  // 6: the newest import line
  const lines = (() => { try { return readFileSync(join(stateDir, 'browser-imports.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return []; } })();
  let last = null; try { last = lines.length ? JSON.parse(lines.at(-1)) : null; } catch {}
  const bad6 = !last ? null : !last.ok ? 'the newest import failed' : last.prompt ? 'the newest import needed the keychain prompt' : last.same === false ? "the newest import changed the owner's cookie file" : null;
  add(6, 'import', !bad6, bad6 ?? (last ? 'ok' : 'none yet'));
  if (bad6) parts.at(-1).stamp = last.at ?? null;
  return parts;
}

const limit = (p, ms) => new Promise((done, fail) => { const t = setTimeout(() => fail(new Error(`the check took longer than ${Math.round(ms / 1000)} seconds`)), ms); p.then(v => { clearTimeout(t); done(v); }, e => { clearTimeout(t); fail(e); }); });

// One check with its memory: closes or opens the browser, logs, and raises one alarm for a fault that is there at two checks in a row.
export async function runHealth(ctx) {
  const { stateDir, now = Date.now, onAlarm = () => {}, log = () => {}, timeoutMs = CHECK_LIMIT_MS } = ctx;
  if (notSet(ctx)) return { notSet: true, ok: true, parts: [] };
  let parts;
  try { parts = await limit(checkHealth(ctx), timeoutMs); }
  catch (e) { parts = [{ n: 0, name: 'check', ok: false, fixed: false, text: String(e?.message ?? e) }]; }
  const before = readJson(healthFile(stateDir)) ?? {}, prev = new Set(before.prev ?? []), alarmed = new Set(before.alarmed ?? []), stamps = before.stamps ?? {};
  const bad = parts.filter(p => !p.ok), badNames = new Set(bad.map(p => p.name));
  // A fault of a record (the import line) that is the same line as at the last check is one failure seen twice, not two.
  const again = p => p.stamp == null || stamps[p.name] !== p.stamp;
  for (const p of bad) if (prev.has(p.name) && !alarmed.has(p.name) && again(p)) { alarmed.add(p.name); try { onAlarm({ part: p.name, text: `the check of the hidden browser found it again: ${p.name}: ${p.text}` }); } catch {} }
  for (const n of [...alarmed]) if (!badNames.has(n)) alarmed.delete(n);
  const closing = bad.filter(p => CLOSING.has(p.name) && !p.fixed);
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(healthFile(stateDir), JSON.stringify({ at: now(), prev: [...badNames], alarmed: [...alarmed], stamps: Object.fromEntries(bad.filter(p => p.stamp != null).map(p => [p.name, p.stamp])) }));
    if (closing.length) writeFileSync(closedFile(stateDir), JSON.stringify({ at: now(), why: closing.map(p => `${p.name}: ${p.text}`).join('; '), retryAt: now() + RECHECK_CLOSED_MS })); else rmSync(closedFile(stateDir), { force: true });
  } catch {}
  try { log({ at: now(), ok: !bad.length, parts: parts.map(({ name, ok, fixed }) => ({ name, ok, fixed })) }); } catch {}
  return { ok: !bad.length, closed: closing.length > 0, parts, ...(closing.length && { recheckMs: RECHECK_CLOSED_MS }) };
}
export const healthLine = r => r.notSet ? ['not set: no worker browser is set up on this Mac'] : r.parts.map(p => `${p.n} ${p.name}: ${p.ok ? 'ok' : p.fixed ? 'fixed' : 'fault'}${p.ok && p.text === 'ok' ? '' : ` (${p.text})`}`);

// A planted look for each app of the settings: what a run does, changing nothing. `start` imports the app's cookies and returns the run's
// environment; `readPage` opens the app's check page in a tab of its own and looks for the signed-in mark; `plant` plants one change for
// the write block; `cleanup` closes the tab and writes the run's line. A signed-out app is recorded and asks nobody.
export async function plantedLooks(ctx) {
  const { apps = [], now = Date.now, start, readPage, plant, quietNow = async () => null, cleanup, lookLine, log = () => {} } = ctx;
  if (notSet(ctx) || !apps.length) return [];
  const out = [];
  for (const app of apps) {
    const run = `planted-${now()}-${out.length}`;
    const r = { app, run, signedIn: false, guard: null, route: null, owned: null };
    try {
      const env = await start(run, app);
      try { const page = await readPage(env, app); r.signedIn = page?.ok === true; r.owned = page?.owned ?? null; if (!r.signedIn) r.why = page?.why; } catch (e) { r.why = String(e?.message ?? e); }
      const g = await plant(env);
      r.guard = g?.guard ?? null; r.route = g?.route ?? null;
      const q = await quietNow().catch(e => ({ quiet: false, why: `the quiet checks did not run: ${String(e?.message ?? e).slice(0, 120)}`, checks: [] }));
      const ok = g?.guard === 'ok' && q?.quiet !== false;
      lookLine({ id: run, when: 'run-end', quiet: ok, why: ok ? 'ok' : g?.guard === 'ok' ? q.why : 'write-block-planted-change', checks: q?.checks ?? [], guard: r.guard, route: r.route, owned: r.owned });
    } catch (e) { r.why = String(e?.message ?? e); r.error = e; }
    finally { try { await cleanup(run, app); } catch (e) { log(`planted look clean-up: ${e.message}`); } }
    out.push(r);
  }
  return out;
}
