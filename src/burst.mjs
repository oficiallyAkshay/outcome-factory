import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// A burst (adapters.agent.burst): Railway cells beside the other machine, whenever a ticket waits for a slot. With a burst block
// the burst is open from the engine's first tick until `endsAt`: a burst row and the kept event `burst-opened`. No run count opens
// it, and a time with no cell does not close it: the cell provider starts a cell when a ticket waits and stops it when it is idle
// (adapters/agent/railway.mjs). One burst at a time. It closes at `endsAt`, and none opens after it. The owner's stop
// (`outcome-factory burst stop`) and the cost cap close it too, and it then stays stopped, over a restart of the engine too, until
// the owner starts it again (`outcome-factory burst start`). No burst block: nothing here runs or writes.

export const CELL_CLIENT = fileURLToPath(new URL('../cell/client.mjs', import.meta.url)); // the command of the cells from the image
// A repository's GitHub address (adapters.repos.<name>.github) in the form a job carries it, or null for none and for any other form.
const ADDRESS_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const addressOf = github => (typeof github === 'string' && ADDRESS_RE.test(github) && !/\/\.{1,2}$|\.git$/i.test(github) ? github : null);
// Does this job command take `--address <owner/name>`? Only the cell client does (cell/client.mjs, run by itself or by node); any other
// command would refuse the option, so it never gets one.
export function takesAddress(cmd) {
  const [first = '', ...more] = (cmd ?? []).map(String);
  const script = /(?:^|[\\/])node(?:\.exe)?$/.test(first) ? more.find(a => !a.startsWith('-')) ?? '' : first;
  return /(?:^|[\\/])cell[\\/]client\.mjs$/.test(script);
}
// The job command of the calls about a cell, from the settings: burst.cmd, else the client of this package for cells from the image, else the remote command.
export const cellCmd = (burst, remoteCmd) => burst?.cmd ?? (burst?.railway?.image ? [process.execPath, CELL_CLIENT] : remoteCmd);
// The major part of a cell version: 5 of 5.1.0, and of the plain 5 that images had before 5.1.0. NaN for any other form.
export const cellMajor = v => Number(/^(\d+)(\.\d+\.\d+)?$/.exec(String(v ?? '').trim())?.[1] ?? NaN);
export const CELL = 'burst:cell:'; // burst:cell:<id>: one Railway cell (adapters/agent/railway.mjs)
export const LIMIT = 'cells:limit:'; // cells:limit:remote|burst: the owner's limit from the app (src/place.mjs limitOf)
export const WANT = 'burst:want'; // the tickets that waited for a burst cell on the last tick (src/controller.mjs)
export const LOST = 'burst:lost:'; // burst:lost:<run id> = the cell that went down while it held the run (src/place.mjs farLost)
export const JOB = 'burst:job:'; // burst:job:<cell id> = the run whose job was sent to that cell and has not ended there (adapters/agent/cells.mjs cellJob)
export const SLOT = 'burst:slot:'; // burst:slot:<run id>: the run took a burst cell (src/place.mjs takeCell); read once at its end
export const COST = 'burst:cost'; // the alarm of a burst the cost cap stopped
export const HELD = 'burst:railway:held'; // { until, n, why }: Railway answered 429, and no Railway call goes before `until` (adapters/agent/railway.mjs)
export const NOROOM = 'burst:noroom'; // { until, why }: every Claude login of the Railway cells is near its limit, so no cell starts and no job goes to Railway (adapters/agent/cells.mjs farLost)
export const NOROOM_RECHECK_MS = 15 * 60_000; // a hold with no known reset time ends after this wait; the next job there is a recheck with one cell
// The hold while it lasts ({ until, why }), else null.
export const noRoomHold = db => { try { const h = JSON.parse(db.kv(NOROOM) ?? 'null'); return h && h.until > db.now() ? h : null; } catch { return null; } };
// The hold is over but no job has worked on a cell since: the recheck, with one cell and one job, until a job there answers.
export const noRoomRecheck = db => db.kv(NOROOM) !== null && !noRoomHold(db);
// The hold of every Railway call while it lasts (GET /api/cells burstHeldUntil, burstHeldReason), else null.
export const railwayHeld = db => { try { const h = JSON.parse(db.kv(HELD) ?? 'null'); return h && h.until > db.now() ? h : null; } catch { return null; } };
const NO_CELL = 'burst:no-cell'; // the alarm an earlier version raised when a burst closed with no cell; the next cell start clears it
const OLD = ['burst:streak', 'burst:far:']; // the rows of the run count an earlier version kept; burstTick drops them
const DONE = 'burst:done', AT = 'burst:at', OPEN = 'burst:open', ROW = 'burst:row:', STOPPED = 'burst:stopped';
const ENDS_AT = '2027-01-03T19:00:00-05:00';

// The settings as the engine uses them, or null when there is no burst block. A bad value throws, naming its field. An `after`
// left in a block from an earlier version is not read.
export function burstOf(b, now = Date.now()) {
  if (b == null) return null;
  const at = f => `adapters.agent.burst.${f}`;
  if (typeof b !== 'object' || Array.isArray(b)) throw new Error(`${at('').slice(0, -1)} must be an object`);
  const whole = (f, d) => { const v = b[f] ?? d; if (!Number.isInteger(v) || v < 1) throw new Error(`${at(f)} must be a whole number of 1 or more`); return v; };
  const more = (f, d) => { const v = b[f] ?? d; if (typeof v !== 'number' || !(v > 0)) throw new Error(`${at(f)} must be a number above 0`); return v; };
  const s = { cells: whole('cells', 4), maxCells: whole('maxCells', 4), idleMinutes: more('idleMinutes', 20), maxDollarsPerHour: more('maxDollarsPerHour', 5), dollarsPerCellHour: more('dollarsPerCellHour', 0.11) };
  if (b.railway != null) s.railway = railwayOf(b.railway, at('railway'));
  // cmd: the job command of every call to a cell (adapters/agent/remote.mjs). With cells from the image and none set, the client of
  // this package (cell/client.mjs); else there is none, and a cell's calls go through remoteSlots.cmd.
  if (b.cmd != null) {
    if (!Array.isArray(b.cmd) || !b.cmd.length || !b.cmd.every(x => typeof x === 'string' && x)) throw new Error(`${at('cmd')} must be a list of the command and its arguments`);
    s.cmd = [...b.cmd];
  } else if (s.railway?.image) s.cmd = [process.execPath, CELL_CLIENT];
  if (s.cells > s.maxCells) throw new Error(`${at('cells')} (${s.cells}) is over ${at('maxCells')} (${s.maxCells})`);
  const ends = typeof (b.endsAt ?? ENDS_AT) === 'string' ? Date.parse(b.endsAt ?? ENDS_AT) : NaN;
  if (!Number.isFinite(ends)) throw new Error(`${at('endsAt')} must be an ISO time`);
  if (ends <= now) throw new Error(`${at('endsAt')} (${b.endsAt ?? ENDS_AT}) is in the past`);
  return { ...s, endsAt: ends };
}

// The Railway block (adapters/agent/railway.mjs): the ids of the project, environment and service whose instances are the cells,
// and where the token lives in the vault ({ vault, item, field }; the vault must be in adapters.agent.secretVaults); upload: the
// cell's code ({ repo, paths, ref, dockerfile, cli }), sent to each copy when the template was deployed by an upload: `paths` are extra files,
// the Dockerfile's own COPY lines name the rest (adapters/agent/railway.mjs).
function railwayOf(r, at) {
  if (typeof r !== 'object' || Array.isArray(r)) throw new Error(`${at} must be an object`);
  for (const f of ['project', 'environment', 'service']) if (typeof r[f] !== 'string' || !r[f].trim()) throw new Error(`${at}.${f} must be the Railway id`);
  const t = r.token;
  if (!t || typeof t !== 'object' || !['vault', 'item', 'field'].every(k => typeof t[k] === 'string' && t[k].trim())) throw new Error(`${at}.token must name { vault, item, field } in the vault`);
  const c = r.cellToken;
  const named = (o, keys) => !!o && typeof o === 'object' && keys.every(k => typeof o[k] === 'string' && o[k].trim());
  if (c != null && !(named(c, ['vault', 'item', 'field']) || named(c.keychain, ['service', 'account']))) throw new Error(`${at}.cellToken must name { vault, item, field } in the vault, or { keychain: { service, account } }`);
  const w = r.was;
  if (w != null && !(named(w, ['project', 'environment', 'service']) && w.project !== r.project)) throw new Error(`${at}.was must name { project, environment, service } of another Railway project`);
  const u = r.upload;
  if (u != null && (typeof u !== 'object' || typeof u.repo !== 'string' || !u.repo.trim() || !Array.isArray(u.paths) || !u.paths.length || !u.paths.every(p => typeof p === 'string' && p.trim()))) throw new Error(`${at}.upload must name { repo, paths } of the cell's code`);
  // image: { name, version? }: cells start from one published image (cell/ in this repository) instead of an upload. The version is
  // the cell version the engine needs: given, else cell/VERSION of this engine. Only a change in cell/ moves it.
  const im = r.image;
  if (im != null) {
    if (u != null) throw new Error(`${at} takes upload or image, not both`);
    if (typeof im !== 'object' || typeof im.name !== 'string' || !im.name.trim()) throw new Error(`${at}.image must name { name } of the published image`);
    if (im.version !== undefined && !(['number', 'string'].includes(typeof im.version) && cellMajor(im.version) >= 1)) throw new Error(`${at}.image.version must be a version like 5.1.0, or the whole number of an image from before 5.1.0`);
  }
  const imageVersion = im ? String(im.version ?? readFileSync(new URL('../cell/VERSION', import.meta.url), 'utf8')).trim() : null;
  return { project: r.project, environment: r.environment, service: r.service,
    ...(im && { image: { name: im.name.trim(), version: imageVersion } }), token: { vault: t.vault, item: t.item, field: t.field }, ...(c && { cellToken: c.keychain ? { keychain: { service: c.keychain.service, account: c.keychain.account } } : { vault: c.vault, item: c.item, field: c.field } }), ...(w && { was: { project: w.project, environment: w.environment, service: w.service } }), ...(r.api && { api: String(r.api) }), ...(u && { upload: { repo: u.repo, paths: u.paths, ref: u.ref ?? 'origin/main', ...(u.dockerfile && { dockerfile: String(u.dockerfile) }), ...(u.cli && { cli: String(u.cli) }) } }), upMinutes: r.upMinutes ?? 10 };
}

// The open burst ({ id, openedAt, cells, running, state }), or null.
export function openBurst(db) {
  const id = db.kv(OPEN);
  return id ? JSON.parse(db.kv(`${ROW}${id}`)) : null;
}

// The burst ends: its row is closed. Unless it is also stopped (stopBurst), the next tick before `endsAt` opens a new one.
export function closeBurst(db, why) {
  const b = openBurst(db);
  if (!b) return false;
  db.kv(`${ROW}${b.id}`, JSON.stringify({ ...b, state: 'closed', closedAt: db.now(), why }));
  db.kvDelete(OPEN);
  db.addEvent({ key: `engine:burst-closed:${b.id}`, source: 'engine', type: 'burst-closed', payload: { id: b.id, why } }, { handled: true });
  return true;
}

// The owner's stop, and the cost cap: the burst closes and none opens until the owner starts it again (startBurst). True when a
// burst was open.
export function stopBurst(db, why) {
  const closed = closeBurst(db, why);
  db.kv(STOPPED, why);
  return closed;
}

// Why the burst is stopped ('by hand', 'cost'), or null.
export const burstStopped = db => db.kv(STOPPED) ?? null;

// The owner starts a stopped burst again (`outcome-factory burst start`): the next tick opens one. False when it was not stopped.
export function startBurst(db) {
  if (db.alarms().some(a => a.key === COST)) db.clearAlarm(COST);
  return db.kvDelete(STOPPED);
}

// The cell provider started a cell in the open burst: the row is no longer `starting` (adapters/agent/railway.mjs).
export function cellStarted(db) {
  const b = openBurst(db);
  if (b?.state === 'starting') db.kv(`${ROW}${b.id}`, JSON.stringify({ ...b, state: 'open' }));
  if (db.alarms().some(a => a.key === NO_CELL)) db.clearAlarm(NO_CELL);
}

// One pass on each tick: opens the burst when none is open (never when it is stopped, never at or after `endsAt`), closes it at
// `endsAt`, and reads the runs that ended since the last pass for those that ended done on a burst cell. Returns the open burst.
export function burstTick(db, burst) {
  for (const k of OLD.flatMap(p => db.kvKeys(p))) db.kvDelete(k);
  if (!burst) { for (const k of db.kvKeys(SLOT)) db.kvDelete(k); return null; }
  if (db.now() >= burst.endsAt) closeBurst(db, 'endsAt');
  else if (!openBurst(db) && !burstStopped(db)) {
    const id = `burst-${db.now()}`, row = { id, openedAt: db.now(), cells: burst.cells, running: 0, state: 'starting' };
    db.kv(`${ROW}${id}`, JSON.stringify(row));
    db.kv(OPEN, id);
    db.addEvent({ key: `engine:burst-opened:${id}`, source: 'engine', type: 'burst-opened', payload: { ...row, maxCells: burst.maxCells, endsAt: burst.endsAt, idleMinutes: burst.idleMinutes, maxDollarsPerHour: burst.maxDollarsPerHour } }, { handled: true });
  }
  const done = JSON.parse(db.kv(DONE) ?? '{"count":0,"last":[]}');
  const [since, seen] = String(db.kv(AT) ?? `${db.now()}:0`).split(':').map(Number);
  let last = [since, seen];
  for (const r of db.runsEndedAfter(since, seen, 1000)) {
    last = [r.ended, r.rid];
    if (db.kvDelete(`${SLOT}${r.id}`) && r.state === 'done') { done.count++; done.last = [...done.last, r.id].slice(-10); }
  }
  db.kv(DONE, JSON.stringify(done));
  db.kv(AT, last.join(':'));
  return openBurst(db);
}

// The runs that ended done on a burst cell, all bursts together: { count, last } with the last 10 run ids (`burst.cellDone` in
// `outcome-factory status --json`).
export const burstDone = db => JSON.parse(db.kv(DONE) ?? '{"count":0,"last":[]}');
