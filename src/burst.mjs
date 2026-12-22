// A burst (adapters.agent.burst): more cells start when the other machine keeps finishing work. The engine counts, in order of
// end time, the runs that ended done on the remote place; a run that failed or was stopped, a local run and a side job set the
// count back to 0, and a run still working counts for nothing. At `after` in a row it opens one burst: a burst row and the kept
// event `burst-opened`, which the cell provider reads. One burst at a time; it closes when the provider says its cells are gone
// (closeBurst) or at `endsAt`, and the count then starts again from 0. No burst block: nothing here runs or writes.
export const SIDE_JOBS = new Set(['filing', 'report', 'posthog-watch', 'proof-check']); // an outcome's side work: it runs here and holds no cell (src/place.mjs)

export const FAR = 'burst:far:'; // burst:far:<run id>: the run took a remote cell (src/controller.mjs); read once at its end
const COUNT = 'burst:count', AT = 'burst:at', OPEN = 'burst:open', ROW = 'burst:row:';
const ENDS_AT = '2027-01-03T19:00:00-05:00';

// The settings as the engine uses them, or null when there is no burst block. A bad value throws, naming its field.
export function burstOf(b, now = Date.now()) {
  if (b == null) return null;
  const at = f => `adapters.agent.burst.${f}`;
  if (typeof b !== 'object' || Array.isArray(b)) throw new Error(`${at('').slice(0, -1)} must be an object`);
  const whole = (f, d) => { const v = b[f] ?? d; if (!Number.isInteger(v) || v < 1) throw new Error(`${at(f)} must be a whole number of 1 or more`); return v; };
  const more = (f, d) => { const v = b[f] ?? d; if (typeof v !== 'number' || !(v > 0)) throw new Error(`${at(f)} must be a number above 0`); return v; };
  const s = { after: whole('after', 5), cells: whole('cells', 8), maxCells: whole('maxCells', 16), idleMinutes: more('idleMinutes', 20), maxDollarsPerHour: more('maxDollarsPerHour', 5) };
  if (s.cells > s.maxCells) throw new Error(`${at('cells')} (${s.cells}) is over ${at('maxCells')} (${s.maxCells})`);
  const ends = typeof (b.endsAt ?? ENDS_AT) === 'string' ? Date.parse(b.endsAt ?? ENDS_AT) : NaN;
  if (!Number.isFinite(ends)) throw new Error(`${at('endsAt')} must be an ISO time`);
  if (ends <= now) throw new Error(`${at('endsAt')} (${b.endsAt ?? ENDS_AT}) is in the past`);
  return { ...s, endsAt: ends };
}

// The open burst ({ id, openedAt, cells, running, state }), or null.
export function openBurst(db) {
  const id = db.kv(OPEN);
  return id ? JSON.parse(db.kv(`${ROW}${id}`)) : null;
}

// The burst ends: its row is closed and the count starts again from 0. The cell provider calls it when its cells are gone.
export function closeBurst(db, why) {
  const b = openBurst(db);
  if (!b) return false;
  db.kv(`${ROW}${b.id}`, JSON.stringify({ ...b, state: 'closed', closedAt: db.now(), why }));
  db.kvDelete(OPEN);
  db.kv(COUNT, 0);
  db.addEvent({ key: `engine:burst-closed:${b.id}`, source: 'engine', type: 'burst-closed', payload: { id: b.id, why } }, { handled: true });
  return true;
}

// One pass on each tick: reads the runs that ended since the last pass and opens or closes the burst. Returns the open burst.
export function burstTick(db, burst) {
  if (!burst) { for (const k of db.kvKeys(FAR)) db.kvDelete(k); return null; }
  if (openBurst(db) && db.now() >= burst.endsAt) closeBurst(db, 'endsAt');
  const [since, seen] = String(db.kv(AT) ?? `${db.now()}:0`).split(':').map(Number);
  let count = Number(db.kv(COUNT) ?? 0), last = [since, seen];
  for (const r of db.runsEndedAfter(since, seen, 1000)) {
    last = [r.ended, r.rid];
    const far = db.kvDelete(`${FAR}${r.id}`);
    if (openBurst(db)) continue; // while a burst is open nothing counts
    count = r.state === 'done' && far && !SIDE_JOBS.has(r.job) ? count + 1 : 0;
    if (count < burst.after || db.now() >= burst.endsAt) continue;
    const id = `burst-${db.now()}`, row = { id, openedAt: db.now(), cells: burst.cells, running: 0, state: 'starting' };
    db.kv(`${ROW}${id}`, JSON.stringify(row));
    db.kv(OPEN, id);
    db.addEvent({ key: `engine:burst-opened:${id}`, source: 'engine', type: 'burst-opened', payload: { ...row, maxCells: burst.maxCells, endsAt: burst.endsAt, idleMinutes: burst.idleMinutes, maxDollarsPerHour: burst.maxDollarsPerHour } }, { handled: true });
    count = 0;
  }
  db.kv(COUNT, count);
  db.kv(AT, last.join(':'));
  return openBurst(db);
}

// The count so far, for the status line.
export const burstCount = db => Number(db.kv(COUNT) ?? 0);
