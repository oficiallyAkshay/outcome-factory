// The old holds: rows an earlier version wrote to keep a ticket on the engine machine (HERE) or off the Railway cells (NOCELL). Nothing
// writes one now: a need is a row of its own (src/needs.mjs). An old hold stays as it is until the next step of its ticket starts, so
// an update never lets them go all at once. `outcome-factory slots holds` lists them.
import { spawn } from 'node:child_process';
import { HERE, NOCELL } from './remote.mjs';
import { NEED, needRow } from '../../src/needs.mjs';
import { ENDED_RUN } from '../../src/stage.mjs';

export const HEREMETA = 'heremeta:'; // heremeta:<ticket id> = { kind, step, at, ... }: what is known of an old hold; { step } alone for one that had no such row
export function metaOf(db, id) { try { return JSON.parse(db.kv(`${HEREMETA}${id}`) ?? 'null'); } catch { return null; } }

// The step the ticket's open run is in, or null.
export function stepOf(db, id) {
  try {
    const run = db.runsOf(id).filter(r => !ENDED_RUN.includes(r.state)).at(-1);
    return run ? db.runSteps(run.id).at(-1)?.id ?? null : null;
  } catch { return null; }
}

// Drops the holds of a ticket that is over, and of one whose next step has started.
export function dropHolds(db, over) {
  const held = new Set([HERE, NOCELL].flatMap(p => db.kvKeys(p).map(k => k.slice(p.length))));
  for (const id of held) {
    const step = stepOf(db, id), meta = metaOf(db, id);
    if (!over(id) && !meta) { db.kv(`${HEREMETA}${id}`, JSON.stringify({ step })); continue; }
    if (over(id) || (step !== null && step !== (meta.step ?? null))) { held.delete(id); for (const p of [HERE, NOCELL]) db.kvDelete(`${p}${id}`); }
  }
  for (const key of db.kvKeys(HEREMETA)) if (!held.has(key.slice(HEREMETA.length))) db.kvDelete(key);
  for (const p of ['heretry:', 'versions:']) for (const key of db.kvKeys(p)) db.kvDelete(key); // rows only an earlier version read
}

// The open tickets with a need or an old hold (GET /api/cells pinned), by the name of the need, or `old:<kind>` for an old hold:
// each with what it lacks, its repository (`repo`: a field of its own, never the thing it lacks), its step and the time. keptHere counts them.
export function pinnedHere(db) {
  const by = {}, add = (k, { ticket, ...x }) => (by[k] ??= []).push({ ticket, repo: db.ticket(ticket)?.repo ?? null, ...x });
  for (const key of db.kvKeys(NEED)) {
    const id = key.slice(NEED.length), row = needRow(db, id);
    for (const n of row?.needs ?? []) add(n, { ticket: id, lacks: n, step: row.step ?? null, since: row.at });
  }
  for (const key of db.kvKeys(HERE)) {
    const id = key.slice(HERE.length), meta = metaOf(db, id);
    add(`old:${meta?.kind ?? 'other'}`, { ticket: id, lacks: db.kv(key), step: meta?.step ?? null, since: meta?.at ?? null });
  }
  return by;
}
export const keptHere = db => Object.fromEntries(Object.entries(pinnedHere(db)).map(([k, v]) => [k, v.length]));

// The job runner's version: the first line `<cmd> --version` prints, or null when it prints none within a few seconds.
export function runnerVersion(cmd, { spawner = spawn, waitMs = 5000 } = {}) {
  return new Promise(resolve => {
    let out = '', timer;
    const end = v => { clearTimeout(timer); resolve(v); };
    try {
      const c = spawner(cmd[0], [...cmd.slice(1), '--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
      timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} end(null); }, waitMs);
      c.stdout.on('data', d => { out += d; });
      c.on('error', () => end(null));
      c.on('close', code => end(code === 0 ? out.trim().split('\n')[0].slice(0, 80) || null : null));
    } catch { end(null); }
  });
}
