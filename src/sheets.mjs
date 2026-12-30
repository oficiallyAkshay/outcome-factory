// The sheets of the machines: what each machine says it can host (src/needs.mjs checkSheet). A sheet describes a machine; it never
// names a ticket and never asks for work. One table on the board keeps them (machine_sheets): machine, hash of the needs fields and
// build, body, whether the machine sent it, time. A new hash adds a row; the same hash moves the time; rows older than 30 days go.
import { backoff } from './until.mjs';
import { createHash } from 'node:crypto';
import { runJob } from '../adapters/agent/remote.mjs';
import { basename } from 'node:path';
import { readFileSync } from 'node:fs';
import { checkSheet, sheetNames, SHEET_FIELDS, SHEET_EXTRA } from './needs.mjs';
import { CELL } from './burst.mjs';
import { sleep } from './time.mjs';
import { REPO } from './releases-check.mjs';

export const ENGINE = 'engine Mac', OTHER = 'other Mac', RAILWAY = 'railway'; // RAILWAY: a Railway slot with no running cell
export const cellName = id => `cell:${id}`;
export const FRESH_MS = 3_600_000; // a sent sheet counts for an hour
export const ASK_EVERY_MS = 600_000, ASK_LIMIT_MS = 30_000;
export const ASK_NOW = 'sheets:ask'; // kv: a time (ms) or 1: something changed (settings, a cell turned healthy, a remote call failed), ask at the first tick from that time on
export const NO_FRESH = 'no fresh sheet';
export const UP_STALE_MS = 900_000; // a cell record that says up, whose health was last read longer ago than this, is not running: the cell tick reads it every minute
// The oldest build whose sheet counts: the cell version of this engine (cell/VERSION), the first one whose sender runs the five checks.
export const MIN_BUILD = `cell-${readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8').trim()}`;
const parts = v => String(v).split('.').map(n => Number.parseInt(n, 10) || 0);
// A build is stale when it is `dev` or a cell version older than `min`. A commit hash has no order, so it is never stale.
export function staleBuild(build, min = MIN_BUILD) {
  const b = String(build ?? '');
  if (b === 'dev') return true;
  if (!b.startsWith('cell-')) return false;
  const x = parts(b.slice(5)), y = parts(min.replace(/^cell-/, ''));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}
export const staleWhy = build => `stale sheet: build ${build} is older than ${MIN_BUILD}`;
export const alarmKey = machine => `sheet:${machine}`;
export const REPOS_ALARM = 'sheet:repos';

export const hashOf = s => createHash('sha1').update(JSON.stringify({ os: s.os, repos: [...s.repos].sort(), minutes: s.minutes, browser: s.browser, board: s.board, rewrite: s.rewrite, vault: s.vault, build: s.build, engine: s.engine, app: s.app, lacks: s.lacks, config: s.config })).digest('hex').slice(0, 16);
const keysOf = ctx => [...(ctx.repoKeys ?? []), 'none'];

// The names a job runner may use for a repository key: the key, the last part of its remote address and of its folder.
export function repoNamesOf(repos = {}) {
  const out = {};
  for (const [key, r] of Object.entries(repos ?? {})) out[key] = [...new Set([key, r?.github && basename(String(r.github)), r?.path && basename(String(r.path))].filter(Boolean).map(s => s.replace(/\.git$/, '')))];
  return out;
}
// The repository keys a machine may take (adapters/agent/remote.mjs reachOf): one list for the other Mac, one for the cells. A machine that
// gets an address with each job (anyRepo) takes every key of its list, whatever list it holds itself.
const reposOf = (machine, far) => (machine === OTHER ? far.repos : far.cellRepos ?? far.repos) ?? [];
const anyRepo = (machine, far) => !!far.byAddress?.[machine === OTHER ? 'other' : 'cells'];
const keyOfName = (name, list, names) => list.find(k => (names?.[k] ?? [k]).includes(name)) ?? null;

// The engine's own sheet: every repository key and `none`, no time limit, everything yes.
export const engineSheet = ctx => ({ os: ctx.platform === 'darwin' || (!ctx.platform && process.platform === 'darwin') ? 'mac' : 'linux', repos: keysOf(ctx).filter(k => !(ctx.far?.railwayOnly ?? []).includes(k)), minutes: null, browser: true, board: true, rewrite: true, vault: true, engine: true, app: true, build: String(ctx.version || 'unknown') });

// The other Mac holds `none` when remoteSlots.home is set, and stops a step at timeoutMin (a null minutes it sent always stands: the machine has no limit of its own, and the engine's cap is a setting, not the machine's word); a cell never holds `none`.
function shape(sheet, machine, far) {
  const repos = sheet.repos.filter(r => r !== 'none');
  if (machine === OTHER) {
    for (const k of far.railwayOnly ?? []) if (repos.includes(k)) repos.splice(repos.indexOf(k), 1);
    if (far.home) repos.push('none');
    return { ...sheet, repos, minutes: sheet.minutes !== null && sheet.minutes > far.timeoutMin ? far.timeoutMin : sheet.minutes };
  }
  return { ...sheet, repos };
}

// A sheet a machine sent: runner names become keys through remoteSlots.repos (an unmapped name is left out), or, for a machine that takes
// any address, the engine's own list stands and `repos` may be missing; then the whole sheet is checked. Throws the field it refuses.
export function fromRunner(body, machine, ctx, build = null) {
  const far = ctx.far;
  if (build && body && typeof body === 'object' && !Array.isArray(body) && typeof body.build === 'string' && !body.build.trim()) body = { ...body, build }; // a cell runner that does not know its build: the cell's own commit stands for it
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('sheet is not an object');
  const known = Object.fromEntries(Object.entries(body).filter(([k]) => !SHEET_FIELDS.includes(k) && !SHEET_EXTRA.includes(k)));
  if (Object.keys(known).length) throw new Error(`sheet field "${Object.keys(known)[0]}" is not a known field`);
  const list = reposOf(machine, far), any = anyRepo(machine, far);
  if (!any && Array.isArray(body.repos) && body.repos.some(r => typeof r !== 'string')) throw new Error('sheet field "repos" names a repository that does not exist');
  const mapped = any ? [...list] : Array.isArray(body.repos) ? [...new Set(body.repos.map(n => keyOfName(n, list, ctx.repoNames)).filter(Boolean))] : body.repos;
  return checkSheet(shape({ ...body, repos: mapped }, machine, far), { repos: keysOf(ctx) });
}

// A machine that never sent a sheet: the engine composes one and marks it not sent.
export function composed(machine, ctx, { names = null } = {}) {
  const far = ctx.far, list = reposOf(machine, far), listed = names && !anyRepo(machine, far) ? new Set(names.map(n => keyOfName(n, list, ctx.repoNames)).filter(Boolean)) : null;
  const repos = list.filter(k => !listed || listed.has(k));
  return shape({ os: machine === OTHER ? 'mac' : 'linux', repos, minutes: far.timeoutMin, browser: false, board: false, rewrite: false, vault: false, build: String(ctx.runner || 'unknown') }, machine, far);
}

const put = (db, machine, sheet, sent) => db.sheetPut({ machine, hash: hashOf(sheet), body: JSON.stringify(sheet), sent });
const newest = (rows, f) => rows.filter(f).sort((a, b) => b.at - a.at)[0] ?? null;
const lastSent = (db, machine) => newest(db.sheetRows(), r => r.machine === machine && r.sent);

// The one function: which sheet counts for a slot. { ok, sheet, sent, at } or { ok: false, why: 'no fresh sheet' }.
//   engine Mac: its own sheet, always.
//   other Mac, a cell: once it has sent a sheet, the newest one, when it is under an hour old; else `no fresh sheet`. Never sent: composed.
//   RAILWAY (a slot with no running cell): the newest sheet any cell sent, whatever its age; none sent: composed for a cell.
export function sheetFor(db, machine, ctx, now = db.now()) {
  if (machine === ENGINE) return { ok: true, sheet: engineSheet(ctx), sent: true, at: now };
  if (machine === RAILWAY) {
    const r = newest(db.sheetRows(), x => x.machine.startsWith('cell:') && x.sent);
    return r ? { ok: true, sheet: JSON.parse(r.body), sent: true, at: r.at } : ctx.far ? { ok: true, sheet: composed('cell', ctx, { names: ctx.runnerNames ?? null }), sent: false, at: now } : { ok: false, why: NO_FRESH };
  }
  const r = lastSent(db, machine);
  if (r) {
    if (now - r.at > FRESH_MS) return { ok: false, why: NO_FRESH };
    const sheet = JSON.parse(r.body);
    return staleBuild(sheet.build) ? { ok: false, stale: true, why: staleWhy(sheet.build) } : { ok: true, sheet, sent: true, at: r.at };
  }
  if (!ctx.far) return { ok: false, why: NO_FRESH };
  return { ok: true, sheet: composed(machine === OTHER ? OTHER : 'cell', ctx, { names: ctx.runnerNames ?? null }), sent: false, at: now };
}

// What each place has now: the fixed names of the remote settings (src/needs.mjs hasOf) and what the newest sheet a machine sent says of
// itself, while that sheet counts (under an hour old, a build that is not stale). The cells have what the newest cell sheet says.
// So a job that needs the board data or the live engine may go to a machine whose sheet says it has them, and to no other.
export function farHas(db, remote, now = db?.now?.() ?? Date.now()) {
  const has = remote?.has ?? {};
  let rows = []; try { rows = db?.sheetRows?.() ?? []; } catch {}
  const counts = r => r && r.sent && now - r.at <= FRESH_MS ? (() => { try { const s = JSON.parse(r.body); return staleBuild(s.build) ? null : s; } catch { return null; } })() : null;
  const add = (list, sheet) => [...new Set([...(list ?? []), ...sheetNames(sheet)])];
  return { ...has, other: add(has.other, counts(newest(rows, r => r.machine === OTHER))), cells: add(has.cells, counts(newest(rows, r => r.machine.startsWith('cell:')))) };
}

// Does the place hold the files of every one of these config repositories (by name), by a sheet it sent that still counts? A step
// there then fills its rule pack itself, so none is sent with it. machine: OTHER or a cell's name; null when the cell the step goes to
// is not known: then every cell sheet that counts must say so, and at least one must.
export function configReady(db, machine, names, now = db?.now?.() ?? Date.now()) {
  if (!db?.sheetRows || !names.length) return false;
  const latest = new Map();
  for (const r of db.sheetRows()) {
    if (!r.sent || now - r.at > FRESH_MS || !(machine === null ? r.machine.startsWith('cell:') : r.machine === machine)) continue;
    if (!latest.has(r.machine) || latest.get(r.machine).at < r.at) latest.set(r.machine, r);
  }
  return latest.size > 0 && [...latest.values()].every(r => {
    try { const s = JSON.parse(r.body); return !staleBuild(s.build) && names.every(n => !!s.config?.[n]?.commit); } catch { return false; }
  });
}

// A repository key of remoteSlots.repos that names no repository (adapters.repos).
export const badRepoKeys = (far, repoKeys) => (far?.repos ?? []).filter(k => !repoKeys.includes(k));
export function repoKeysAlarm(db, far, repoKeys) {
  const bad = badRepoKeys(far, repoKeys);
  if (bad.length) { if (!db.alarmed(REPOS_ALARM).count) db.alarm({ key: REPOS_ALARM, text: `remoteSlots.repos names ${bad.length === 1 ? 'a repository' : 'repositories'} that adapters.repos does not hold: ${bad.join(', ')}` }); }
  else db.clearAlarm?.(REPOS_ALARM);
  return bad;
}

// A repos name of a sent sheet that remoteSlots.repos leaves out is left out of the stored sheet. That is the owner's choice of which
// repositories a burst machine takes, so it is no fault and raises no alarm. The alarm the older code raised is cleared when seen.
const clearNamesAlarm = (db, machine) => db.clearAlarm?.(`sheet-names:${machine}`);
// An alarm of a machine that is gone (a cell that was stopped) is never asked again, so its row is dropped at every ask. A clear would
// count as a recovery, and many of them file a fix ticket for a cause that no longer exists.
const sweepNamesAlarms = db => db.dropAlarms?.('sheet-names:');

// The engine itself asks for the sheet, so an engine that "did not answer" that machine was only restarting or busy: no lack of the machine.
// The engine is asked for again in a minute, and until it answers the last word of the machine stands, for an hour at most: a link that
// stays broken longer is a lack. ENGINE_DROP (kv, ms): since when the machine got no answer.
export const ENGINE_DROP = 'sheets:enginedrop', DROP_AGAIN_MS = 60_000;
const DROPPED = /answered 50[234]\b|time(?:d )?-?out|aborted|fetch failed|ECONN/i;
function overDrop(db, machine, body) {
  if (machine !== OTHER) return body;
  if (body.engine !== false || !DROPPED.test(String(body.lacks?.engine ?? ''))) { db.kvDelete(ENGINE_DROP); return body; }
  const last = lastSent(db, machine), lately = !!last && db.now() - last.at <= FRESH_MS; // a machine that was silent for an hour starts a new count
  const since = (lately && Number(db.kv(ENGINE_DROP) ?? 0)) || db.now();
  if (db.now() - since > FRESH_MS) return body;
  db.kv(ENGINE_DROP, String(since));
  db.kv(ASK_NOW, String(db.now() + DROP_AGAIN_MS));
  let held = false; try { held = JSON.parse(last?.body ?? '{}').engine === true; } catch {}
  if (!held) return body;
  const { engine: _, ...lacks } = body.lacks;
  return { ...body, engine: true, lacks };
}

// The sheet of one machine: asked of its job runner (`ask(host)` gives { code, out } or null), refused whole with one alarm that names
// the field, or composed when the runner does not know the verb.
async function one(db, machine, host, ctx, ask, build = null) {
  const a = await ask(host).catch(() => null);
  let body = null;
  if (a && a.code === 0) { const line = String(a.out ?? '').trim().split('\n').filter(Boolean).pop(); try { body = line ? JSON.parse(line) : null; } catch { body = null; } }
  if (body === null || typeof body !== 'object') {
    if (!lastSent(db, machine)) put(db, machine, composed(machine === OTHER ? OTHER : 'cell', ctx, { names: await Promise.resolve(ctx.runnerRepos?.()).catch(() => null) }), false);
    return;
  }
  if (!Array.isArray(body)) body = overDrop(db, machine, body);
  try { put(db, machine, fromRunner(body, machine, ctx, build), true); db.clearAlarm?.(alarmKey(machine)); clearNamesAlarm(db, machine); }
  catch (e) { if (!db.alarmed(alarmKey(machine)).count) db.alarm({ key: alarmKey(machine), text: `the sheet of ${machine} is refused: ${e.message}. The last good sheet stays until it is an hour old.` }); }
}

// One ask of every machine: the engine's own sheet, the other Mac and each Railway cell that is up. Each ask has its own 30 second limit.
// ctx: { far, repoKeys, repoNames, version, runner, runnerRepos(): names|null, cells: [{id, url}] }; ask(host): the job runner's `sheet`.
// A machine whose ask hangs (the runner, its repository list) is let go after ASK_LIMIT_MS * 2, so one machine never holds the others
// and the next ask always starts.
const within = (p, ms) => { const nap = sleep(ms); Promise.resolve(p).catch(() => {}).finally(() => nap.wake()); return nap; };
export const putEngine = (db, ctx) => put(db, ENGINE, engineSheet(ctx), true); // the engine Mac's own sheet, sent again at every tick
export async function askSheets(db, ctx, ask) {
  putEngine(db, ctx);
  sweepNamesAlarms(db);
  const upNames = new Set((ctx.cells ?? []).filter(c => isUp(c, db.now())).map(c => cellName(c.id)));
  // A cell that is no longer up sends no good sheet, so nothing else would clear its alarms: clear them here.
  for (const a of db.alarms?.() ?? []) {
    const machine = a.key.startsWith('sheet:cell:') ? a.key.slice(6) : null;
    if (machine && !upNames.has(machine)) { db.clearAlarm?.(alarmKey(machine)); clearNamesAlarm(db, machine); }
  }
  if (!ctx.far) return;
  const cells = (ctx.cells ?? []).filter(c => isUp(c, db.now()) && c.url), ms = ctx.limitMs ?? ASK_LIMIT_MS * 2;
  await Promise.allSettled([within(one(db, OTHER, undefined, ctx, ask).then(() => updateStale(db, ctx)), ms), ...cells.map(c => within(one(db, cellName(c.id), c.url, ctx, ask, c.ref ?? ctx.runner ?? 'cell'), ms))]);
}

// A stale sheet of the other Mac (a `dev` build, or older than MIN_BUILD): the engine takes the next step itself. It sends one job to the
// Mac's own receiver that updates the receiver from current main, and asks for the sheet again. When it cannot send the job, or the next
// ask after the job (a cycle later) is still stale, it raises one alarm, the hand step: the commands of the cell guide section "Set up a
// Mac with the five things" and each thing the sheet lacks, and sends the job again each hour while the sheet stays stale: one failed job
// must not keep that Mac on an old receiver. A current sheet clears both.
export const UPDATE_SENT = 'sheets:update'; // kv (json): the update jobs sent for the build now needed: { at, n, need, answer }
export const UPDATE_AGAIN_MS = 60 * 60_000; // the wait after the first job; it doubles with each job that did not take, up to UPDATE_AGAIN_MAX_MS
export const UPDATE_AGAIN_MAX_MS = 24 * 60 * 60_000;
export const updateWait = n => backoff(n, UPDATE_AGAIN_MS, UPDATE_AGAIN_MAX_MS);
const lastJob = db => { try { const j = db.kvJson(UPDATE_SENT); return j && typeof j === 'object' && Number.isFinite(j.at) ? j : null; } catch { return null; } };
export const handKey = `sheet-update:${OTHER}`;
export const COMMANDS = ['node cell/mac.mjs update --root <folder>', 'node cell/mac.mjs status --root <folder>', 'node cell/client.mjs --at <address> --keychain <service>:<account> sheet'];
// The job starts in a checkout of the home repository, so it names the one that holds the receiver.
export const UPDATE_JOB = `Update the job receiver of this Mac from current main. Make a fresh clone of the main branch of https://github.com/${REPO} (not of the repository you start in), find the folder this receiver was installed with (its --root), run \`${COMMANDS[0]}\` from the clone, then run \`${COMMANDS[1]}\` and print its line. Change nothing else.`;
const lacksOf = sheet => Object.entries(sheet.lacks ?? {}).map(([k, v]) => `${k} (${v})`);
export async function updateStale(db, ctx) {
  const r = lastSent(db, OTHER), sheet = r ? JSON.parse(r.body) : null;
  if (!sheet || !staleBuild(sheet.build)) { db.kvDelete?.(UPDATE_SENT); db.clearAlarm?.(handKey); return; }
  const job = lastJob(db), now = db.now(), newer = !!job && job.need !== MIN_BUILD;
  const lately = !!job && !newer && now - job.at < ASK_EVERY_MS; // the job was sent lately: give the receiver its cycle
  const due = !job || newer || now - job.at >= updateWait(job.n);
  let why = job ? `it was still stale after ${job.n === 1 ? 'an update job' : `${job.n} update jobs`}${job.answer ? `; the last job answered: ${job.answer}` : ''}` : null;
  if (due) {
    if (typeof ctx.update !== 'function') why = 'the engine has no job runner to send the update through';
    else try {
      const out = await ctx.update(UPDATE_JOB), answer = String(out ?? '').trim().slice(-300);
      db.kv(UPDATE_SENT, JSON.stringify({ at: now, n: newer || !job ? 1 : job.n + 1, need: MIN_BUILD, answer }));
      db.kv(ASK_NOW, '1'); return;
    } catch (e) { why = `the update job did not run: ${String(e?.message ?? e).slice(0, 150)}`; }
  } else if (!why) return;
  if (lately && !db.alarmed(handKey).count) return;
  const lacks = lacksOf(sheet);
  const text = `The other Mac's sheet is stale (build ${sheet.build}) and ${why}. Do these on that Mac, from a current checkout, as the cell guide section "Set up a Mac with the five things" says: ${COMMANDS.join('; ')}. It still lacks: ${lacks.length ? lacks.join('; ') : 'nothing named'}.`;
  if (db.alarmed(handKey).count && db.alarms?.().find(a => a.key === handKey)?.text === text) return;
  db.alarm({ key: handKey, text });
}

// A cell record is up when it says so and its health was read lately: a record nobody reads any more (the burst is off, Railway
// gave no answer) is not a running cell, and no sheet is expected of it.
export const isUp = (c, now) => !!c && c.state === 'up' && ((c.checkedAt ?? c.upAt) === undefined || now - (c.checkedAt ?? c.upAt) <= UP_STALE_MS);
export const upCells = db => db.kvKeys(CELL).map(k => { try { return db.kvJson(k); } catch { return null; } }).filter(c => isUp(c, db.now()));

// `slots check --three-counts`'s sibling: the expected machines (the engine Mac, the other Mac when its count is over 0, each cell that is up)
// with no sheet of their own sent in the last hour, plus 1 when the counts or the cell records cannot be read.
export function checkSheets(db, now = db.now()) {
  let n = 0, otherMac = 0, cells = [];
  try { if (db.slotCount('this-mac') === null) n++; otherMac = db.slotCount('production-mac') ?? 0; } catch { n++; }
  try { cells = upCells(db); } catch { n++; }
  const sent = new Set(db.sheetRows().filter(r => r.sent && now - r.at <= FRESH_MS).map(r => r.machine));
  const expected = [ENGINE, ...(otherMac > 0 ? [OTHER] : []), ...cells.map(c => cellName(c.id))];
  return n + expected.filter(m => !sent.has(m)).length;
}

// The job runner's version: the first line `<cmd> --version` prints, or null when it prints none within a few seconds. The sheet of the
// other machine carries it (askSheets, `runner`).
export const runnerVersion = (cmd, { spawner, waitMs = 5000 } = {}) => runJob({ cmd, args: ['--version'], spawner, waitMs, done: (code, out) => code === 0 ? out.trim().split('\n')[0].slice(0, 80) || null : null });
