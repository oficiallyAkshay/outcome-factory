// The one question a slot is asked before it takes a step: may this machine host the next agent step of this run? The answer is
// { ok: true } or { ok: false, reason }, worked out from facts read at that moment. It decides only whether a slot may host a kind of
// work, never which machine a ticket goes to and never the order of the queue.
//   1. the holds of a machine today (the other Mac down or over its load guard, the Railway call limit): `holds(machine)` gives a reason
//   2. what the place has against what the step needs (src/needs.mjs lacking)
//   3. the tries that ended `lacked` for this ticket and step on a sheet with the same hash (src/tries.mjs): reach `ticket` refuses
//      every run of the ticket, reach `run` refuses that run only. A lack stops counting when the sheet hash changes or the ticket
//      text or its answers change (the hash a try keeps in `inputs`). Limits, cancels, restarts, heat and network drops never lack.
import { lacking, needsOf, needRow, hasFromSheet, lackedBySheet } from './needs.mjs';
import { SIDE_JOBS } from './job-kinds.mjs';
import { LIVE_STAGES } from './stage.mjs';
import { inputsHash } from './tries.mjs';
import { sheetFor, hashOf, ENGINE, OTHER, RAILWAY } from './sheets.mjs';

export { ENGINE, OTHER, RAILWAY };
// The kind of place a machine name stands for (src/needs.mjs PLACES).
export const placeOfMachine = machine => (machine === ENGINE ? 'here' : machine === OTHER ? 'other' : 'cells');

// The hash of the sheet that counts for the slot's machine, or null when none counts (a sheet places nothing: no sheet is no refusal).
// ctx.hashes (a Map of machine to hash) holds answers already read for this call: a pass over many tickets reads each sheet once.
export function sheetHash(db, machine, ctx = {}) {
  if (ctx.hashes?.has(machine)) return ctx.hashes.get(machine);
  try { const got = sheetFor(db, machine, ctx.sheet ?? {}, ctx.now ?? db.now()); return got.ok ? hashOf(got.sheet) : null; } catch { return null; }
}

// The remote slots with the other Mac's list taken from its own sheet: what the fixed list gives, and each thing its sheet reports.
// A thing its check does not report is lacking, and the refusal names the thing with the reason the sheet gave.
export function withSheet(db, remote, ctx = {}, machine = OTHER) {
  if (!remote?.has) return { remote, why: {} };
  let got = null;
  if (ctx.sheets?.has(machine)) got = ctx.sheets.get(machine);
  else { try { got = sheetFor(db, machine, ctx.sheet ?? {}, ctx.now ?? db.now()); } catch {} ctx.sheets?.set(machine, got); } // ctx.sheets: answers already read for this call
  if (!got?.ok) return { remote, why: {}, stale: got?.stale ? got.why : null };
  const place = placeOfMachine(machine);
  return { remote: { ...remote, has: { ...remote.has, [place]: [...new Set([...(remote.has[place] ?? []), ...hasFromSheet(got.sheet)])] } }, why: Object.fromEntries(lackedBySheet(got.sheet).map(l => [l.name, l.why])) };
}

// A lacked try that still counts against `run` on a sheet of `hash`: of this ticket and step, on that sheet hash, from the same ticket
// text and answers, and (for reach `run`) of this run. Returns its `why`, or null.
export function lackOn(db, run, hash) {
  if (!hash || !run?.ticket) return null;
  const t = db.lackedTries(run.ticket, run.step ?? null).find(x => x.sheet === hash && (x.inputs ?? null) === (run.inputs ?? null) && (x.reach === 'ticket' || x.run === run.id));
  return t ? (t.why || 'an earlier try lacked what this step needs') : null;
}

// slot: a machine name (the engine Mac, the other Mac, `cell:<id>`) or RAILWAY for a Railway slot with no running cell.
// run: { id, ticket, step, needs, inputs }: `needs` is the list of names the next agent step needs, `inputs` the hash of the ticket text and its answers.
// ctx: { remote (the remote slots as the engine reads them), sheet (the context of sheetFor), holds(machine) -> reason | null }.
export function mayHost(db, slot, run, ctx = {}) {
  const held = ctx.holds?.(slot) ?? null;
  if (held) return { ok: false, reason: held };
  const { remote, why, stale } = slot === OTHER ? withSheet(db, ctx.remote, ctx, slot) : { remote: ctx.remote, why: {} };
  const need = lacking(remote, placeOfMachine(slot), run.needs ?? []);
  if (need.length && stale) return { ok: false, reason: `it lacks ${need.join(', ')} (${stale})`, need };
  if (need.length) return { ok: false, reason: `it lacks ${need.map(n => (why[n] ? `${n} (${why[n]})` : n)).join(', ')}`, need };
  const lacked = lackOn(db, run, sheetHash(db, slot, ctx));
  return lacked ? { ok: false, reason: lacked } : { ok: true };
}

// The ticket is held when no known machine may host the step: every place lacks a need, or every known sheet is refused by a lacked
// try. { held: false } or { held: true, reason, needs } for the card and one alarm.
export const DAYS_30 = 30 * 86_400_000;
export function noHost(db, run, ctx = {}) {
  const needs = run.needs ?? [], remote = withSheet(db, ctx.remote, ctx).remote;
  if (needs.length && ['here', 'other', 'cells'].every(p => lacking(remote, p, needs).length)) {
    const none = needs.filter(n => ['here', 'other', 'cells'].every(p => lacking(remote, p, [n]).length));
    return { held: true, needs: none, reason: none.length ? `no machine has ${none.join(', ')}` : 'no one machine has all the step needs' };
  }
  const since = (ctx.now ?? db.now()) - DAYS_30, hashes = new Set(db.sheetRows().filter(r => r.at >= since).map(r => r.hash));
  if (hashes.size && [...hashes].every(h => lackOn(db, run, h))) return { held: true, needs: [], reason: 'every known machine sheet lacked what an earlier try of this step needed' };
  return { held: false };
}

// Why a machine may not host the ticket now, from the lacked tries alone (a lack of this ticket on the machine's newest sheet, from
// the same ticket text and answers), or null. The card reads it.
export const lackWhy = (db, ticket, machine = OTHER, ctx = {}) => (ticket?.id ? lackOn(db, { ticket: ticket.id, step: null, id: null, inputs: inputsHash(db, ticket) }, sheetHash(db, machine, ctx)) : null);

// The open tickets that only the engine machine may host now: the other machine and a Railway slot both refuse the ticket by mayHost.
// { <what it lacks>: [{ ticket, repo, lacks, step, since }] }: a name of a need, or `lacked` for a lack an earlier try found. Worked out
// at each call and never stored (GET /api/cells pinned). It writes nothing: no refusal row.
// ctx.cells: the engine has Railway cells (the burst block).
export function pinnedOf(db, remote, ctx = {}) {
  const by = {};
  if (!remote) return by;
  ctx = { ...ctx, hashes: new Map(), sheets: new Map() };
  for (const m of [ENGINE, OTHER, RAILWAY]) ctx.hashes.set(m, sheetHash(db, m, { ...ctx, remote, hashes: null }));
  for (const t of db.tickets()) {
    if (!LIVE_STAGES.includes(t.stage) || !t.job || SIDE_JOBS.has(t.job)) continue;
    const run = { id: null, ticket: t.id, step: null, needs: needsOf(db, t, remote), inputs: inputsHash(db, t) }, c = { ...ctx, remote };
    if (!mayHost(db, ENGINE, run, c).ok) continue;
    // The machines that may take the repository at all (the settings): a ticket is pinned only when each of them refuses it.
    const kinds = [(t.repo ? remote.repos.includes(t.repo) : !!remote.home) && OTHER, ctx.cells && t.repo && (remote.cellRepos ?? remote.repos).includes(t.repo) && RAILWAY].filter(Boolean);
    const away = kinds.map(m => mayHost(db, m, run, c));
    if (!away.length || away.some(a => a.ok)) continue;
    const row = needRow(db, t.id), lacks = away[0].reason;
    for (const n of away[0].need?.length ? away[0].need : ['lacked']) (by[n] ??= []).push({ ticket: t.id, repo: t.repo ?? null, lacks, step: row?.step ?? null, since: row?.at ?? null });
  }
  return by;
}

// The start pass asks the same question for a ticket before its run has a slot: the next step is not known yet, so the needs are those
// of the ticket and its job. `kind` is the machine kind asked: OTHER or RAILWAY. Returns true when the slot may host the ticket.
export function mayTake(db, kind, ticket, remote, holds = null) {
  if (!remote) return false;
  const got = mayHost(db, kind, { id: null, ticket: ticket?.id ?? null, step: null, needs: needsOf(db, ticket, remote), inputs: inputsHash(db, ticket) }, { remote, holds });
  if (!got.ok && ticket?.id) { try { db.refusalNote({ ticket: ticket.id, machine: kind, reason: got.reason }); } catch {} } // the history of refusals: nothing reads it to decide
  return got.ok;
}
