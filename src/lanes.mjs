// A lane is a row: a filter (repositories or tracker teams) and a fixed slot count. An outcome whose head has a stream:<id> label is in
// that lane whatever its repository (src/router.mjs). A lane with no key holds only such outcomes. One catch-all lane takes every
// outcome no other lane holds. A pool runs some jobs (triage, review) for every lane. The machine total is the sum
// of all slots. A lane or pool is live (the engine starts its work) or off; without a mode it is live.
import { httpError } from './http-error.mjs';

export const MODES = ['live', 'off'];
export const modeOf = l => l.mode ?? 'live';
export const KEYS = ['repo', 'team'];
// A factory always has a workstream: a config with none (an earlier version's, or one written by hand) gets this one.
// A lane with no key: it holds only the outcomes labelled for it, and such lanes share the machine total.
export const byLabel = l => !l.catchAll && !l.key && !l.values;
// The work stream a ticket's stream:<id> label names, or null. One label each: a second is ignored (the engine writes one, src/unstick.mjs).
export const STREAM = 'stream:';
export const streamOf = t => (t?.labels ?? []).find(n => String(n).toLowerCase().startsWith(STREAM))?.slice(STREAM.length) ?? null;
// A ticket's labels with its stream label set to `id`: any other stream label goes.
export const withStream = (labels = [], id) => [...labels.filter(n => !String(n).toLowerCase().startsWith(STREAM)), `${STREAM}${id}`];
export const withLanes = lanes => (lanes?.length ? lanes : [{ id: 'main', catchAll: true, slots: 2 }]);

export function checkLanes(lanes = [], pools = []) {
  const out = [];
  const kinds = [...new Set(lanes.filter(l => !l.catchAll && !byLabel(l)).map(l => l.key))];
  for (const k of kinds) if (!KEYS.includes(k)) out.push(`lane key ${k} is not one of ${KEYS.join(', ')}`);
  if (kinds.length > 1) out.push(`lanes mix key kinds: ${kinds.join(' and ')}; use one kind per install`);
  const catchAll = lanes.filter(l => l.catchAll);
  if (catchAll.length > 1) out.push(`more than one catch-all lane: ${catchAll.map(l => l.id).join(', ')}`);
  const where = {};
  for (const l of lanes) if (!l.catchAll) for (const v of l.values ?? []) {
    if (where[v] && where[v] !== l.id) out.push(`value ${v} is in lanes ${where[v]} and ${l.id}`);
    else if (where[v] === l.id) out.push(`value ${v} is listed twice in lane ${l.id}`);
    where[v] = l.id;
  }
  const ids = {};
  for (const x of [...lanes, ...pools]) { if (ids[x.id]) out.push(`id ${x.id} is used twice`); ids[x.id] = true; }
  const jobAt = {};
  for (const p of pools) for (const j of p.jobs ?? []) {
    if (jobAt[j]) out.push(`job ${j} is in pools ${jobAt[j]} and ${p.id}`);
    jobAt[j] = p.id;
  }
  for (const x of [...lanes, ...pools]) if (!Number.isInteger(x.slots) || x.slots < 0) out.push(`${x.id}: slots must be a whole number, 0 or more`);
  return out;
}

// The lanes as the app lists them (laneOrder, PUT /api/lanes/order): the named ones in the saved order, then the rest in config order.
// Only reads use it: routing, slots and the scheduler keep the config order.
export function listed(lanes = [], order = []) {
  const at = new Map((order ?? []).map((id, i) => [id, i])), pos = l => at.get(l.id) ?? at.size;
  return [...lanes].sort((a, b) => pos(a) - pos(b));
}

export function layoutOf(lanes = [], slots = 2, pools = []) {
  const problems = checkLanes(lanes, pools);
  if (problems.length) throw httpError(400, `lanes: ${problems.join('; ')}`, { details: problems });
  const key = lanes.find(l => !l.catchAll && !byLabel(l))?.key ?? 'repo';
  const sum = [...lanes, ...pools].reduce((n, x) => n + x.slots, 0);
  // Lanes by label share the machine total (slots).
  // cap: the machine total a lane may take at most, before the sum lowers it (the Settings field's top).
  const cap = lanes.some(byLabel) && slots > 0 ? slots : sum;
  return { key, lanes, pools, total: Math.min(cap, sum), cap };
}
