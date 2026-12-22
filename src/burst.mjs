// A burst (adapters.agent.burst): Railway cells beside the other machine, whenever a ticket waits for a slot. With a burst block
// the burst is open from the engine's first tick until `endsAt`: a burst row and the kept event `burst-opened`. No run count opens
// it, and a time with no cell does not close it: the cell provider starts a cell when a ticket waits and stops it when it is idle
// (adapters/agent/railway.mjs). One burst at a time. It closes at `endsAt`, and none opens after it. The owner's stop
// (`outcome-factory burst stop`) and the cost cap close it too, and it then stays stopped, over a restart of the engine too, until
// the owner starts it again (`outcome-factory burst start`). The streak (`burst.streak` in `outcome-factory status --json`) counts
// the runs in a row that ended done on the remote place: a run that failed or was stopped, a local run, a side job and a done
// build with no pushed branch set it back to 0, and a run still working counts for nothing. It opens and closes nothing. No burst
// block: nothing here runs or writes.
export const SIDE_JOBS = new Set(['filing', 'report', 'posthog-watch', 'proof-check']); // an outcome's side work: it runs here and holds no cell (src/place.mjs)

export const CELL = 'burst:cell:'; // burst:cell:<id>: one Railway cell (adapters/agent/railway.mjs)
export const LIMIT = 'cells:limit:'; // cells:limit:remote|burst: the owner's limit from the app (src/place.mjs limitOf)
export const WANT = 'burst:want'; // the tickets that waited for a burst cell on the last tick (src/controller.mjs)
export const LOST = 'burst:lost:'; // burst:lost:<run id> = the cell that went down while it held the run (src/place.mjs farLost)
export const FAR = 'burst:far:'; // burst:far:<run id>: the run took a remote cell (src/controller.mjs); read once at its end
export const JOB = 'burst:job:'; // burst:job:<cell id> = the run whose job was sent to that cell and has not ended there (adapters/agent/cells.mjs cellJob)
export const SLOT = 'burst:slot:'; // burst:slot:<run id>: the run took a burst cell (src/place.mjs takeCell); read once at its end
export const COST = 'burst:cost'; // the alarm of a burst the cost cap stopped
const NO_CELL = 'burst:no-cell'; // the alarm an earlier version raised when a burst closed with no cell; the next cell start clears it
const DONE = 'burst:done', STREAK = 'burst:streak', AT = 'burst:at', OPEN = 'burst:open', ROW = 'burst:row:', STOPPED = 'burst:stopped';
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
  if (s.cells > s.maxCells) throw new Error(`${at('cells')} (${s.cells}) is over ${at('maxCells')} (${s.maxCells})`);
  const ends = typeof (b.endsAt ?? ENDS_AT) === 'string' ? Date.parse(b.endsAt ?? ENDS_AT) : NaN;
  if (!Number.isFinite(ends)) throw new Error(`${at('endsAt')} must be an ISO time`);
  if (ends <= now) throw new Error(`${at('endsAt')} (${b.endsAt ?? ENDS_AT}) is in the past`);
  return { ...s, endsAt: ends };
}

// The Railway block (adapters/agent/railway.mjs): the ids of the project, environment and service whose instances are the cells,
// and where the token lives in the vault ({ vault, item, field }; the vault must be in adapters.agent.secretVaults); upload: the
// cell's code ({ repo, paths, ref, cli }), sent to each copy when the template was deployed by an upload.
function railwayOf(r, at) {
  if (typeof r !== 'object' || Array.isArray(r)) throw new Error(`${at} must be an object`);
  for (const f of ['project', 'environment', 'service']) if (typeof r[f] !== 'string' || !r[f].trim()) throw new Error(`${at}.${f} must be the Railway id`);
  const t = r.token;
  if (!t || typeof t !== 'object' || !['vault', 'item', 'field'].every(k => typeof t[k] === 'string' && t[k].trim())) throw new Error(`${at}.token must name { vault, item, field } in the vault`);
  const u = r.upload;
  if (u != null && (typeof u !== 'object' || typeof u.repo !== 'string' || !u.repo.trim() || !Array.isArray(u.paths) || !u.paths.length || !u.paths.every(p => typeof p === 'string' && p.trim()))) throw new Error(`${at}.upload must name { repo, paths } of the cell's code`);
  return { project: r.project, environment: r.environment, service: r.service, token: { vault: t.vault, item: t.item, field: t.field }, ...(r.api && { api: String(r.api) }), ...(u && { upload: { repo: u.repo, paths: u.paths, ref: u.ref ?? 'origin/main', ...(u.cli && { cli: String(u.cli) }) } }), upMinutes: r.upMinutes ?? 10 };
}

// A build run pushed its branch: its push step (template/runbooks/build.json) ended done with the branch name, not 'no-change'.
const pushed = (db, r) => db.runSteps(r.id).some(s => /(^|[>/])push$/.test(s.id) && s.state === 'done' && typeof s.output === 'string' && s.output && s.output !== 'no-change');

// The run ended well on the production remote host: done there, no side job, and a build pushed its branch.
const endedWell = (db, r, far) => r.state === 'done' && !!far && !SIDE_JOBS.has(r.job) && (r.job !== 'build' || pushed(db, r));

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
// `endsAt`, and reads the runs that ended since the last pass for the streak. Returns the open burst.
export function burstTick(db, burst) {
  if (!burst) { for (const k of [...db.kvKeys(FAR), ...db.kvKeys(SLOT)]) db.kvDelete(k); return null; }
  if (db.now() >= burst.endsAt) closeBurst(db, 'endsAt');
  else if (!openBurst(db) && !burstStopped(db)) {
    const id = `burst-${db.now()}`, row = { id, openedAt: db.now(), cells: burst.cells, running: 0, state: 'starting' };
    db.kv(`${ROW}${id}`, JSON.stringify(row));
    db.kv(OPEN, id);
    db.addEvent({ key: `engine:burst-opened:${id}`, source: 'engine', type: 'burst-opened', payload: { ...row, maxCells: burst.maxCells, endsAt: burst.endsAt, idleMinutes: burst.idleMinutes, maxDollarsPerHour: burst.maxDollarsPerHour } }, { handled: true });
  }
  const done = JSON.parse(db.kv(DONE) ?? '{"count":0,"last":[]}');
  const [since, seen] = String(db.kv(AT) ?? `${db.now()}:0`).split(':').map(Number);
  let streak = Number(db.kv(STREAK) ?? 0), last = [since, seen];
  for (const r of db.runsEndedAfter(since, seen, 1000)) {
    last = [r.ended, r.rid];
    streak = endedWell(db, r, db.kvDelete(`${FAR}${r.id}`)) ? streak + 1 : 0;
    if (db.kvDelete(`${SLOT}${r.id}`) && r.state === 'done') { done.count++; done.last = [...done.last, r.id].slice(-10); }
  }
  db.kv(STREAK, streak);
  db.kv(DONE, JSON.stringify(done));
  db.kv(AT, last.join(':'));
  return openBurst(db);
}

// The production remote runs in a row that ended well (`burst.streak` in `outcome-factory status --json`).
export const burstStreak = db => Number(db.kv(STREAK) ?? 0);

// The runs that ended done on a burst cell, all bursts together: { count, last } with the last 10 run ids (`burst.cellDone` in
// `outcome-factory status --json`).
export const burstDone = db => JSON.parse(db.kv(DONE) ?? '{"count":0,"last":[]}');
