// A lane is a row: a filter (repositories or tracker teams) and a fixed slot count. An outcome whose head has a stream:<id> label is in
// that lane whatever its repository (src/router.mjs). A lane with no key holds only such outcomes. One catch-all lane takes every
// outcome no other lane holds. A pool runs some jobs (triage, review) for every lane. The machine total is the sum
// of all slots. A lane or pool is live (the engine starts its work) or off; without a mode it is live.
import { httpError } from './http-error.mjs';

export const MODES = ['live', 'off'];
export const modeOf = l => l.mode ?? 'live';
// The name people read for a work stream: the one set on it, else one made from its id ("app-public" reads "App Public").
export const NAME_MAX = 40;
export const idName = id => String(id).split(/[-_.\s]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
// Person text names a stream by its set name; one with none keeps its id, as before.
export const shownOf = l => l.name || l.id;
export const nameOf = l => l.name || idName(l.id);
// The faults of a name for lane `id` among `lanes`, in plain words (none when it is fine). The name is trimmed first by the caller.
export function nameFaults(lanes, id, name) {
  const out = [];
  if (name.length > NAME_MAX) out.push(`the name is ${name.length} characters long: use ${NAME_MAX} or fewer`);
  if (/[\r\n\u2028\u2029]/.test(name)) out.push('the name holds a line break: write it on one line');
  const low = name.toLowerCase(), same = lanes.find(l => l.id !== id && nameOf(l).toLowerCase() === low);
  if (name && same) out.push(`another work stream (${same.id}) already reads as "${nameOf(same)}": pick a different name`);
  return out;
}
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
// It is also the order the streams start work in (ranked). It changes no routing and no slot count.
export function listed(lanes = [], order = []) {
  const at = new Map((order ?? []).map((id, i) => [id, i])), pos = l => at.get(l.id) ?? at.size;
  return [...lanes].sort((a, b) => pos(a) - pos(b));
}

// The one rule for which work stream starts work first: each lane's rank, the higher first. With a saved list order (laneOrder) the
// place in it decides, the first one highest, and a lane it does not name comes after every named one; the `rank` of the config is
// then not read. With none saved, `rank` decides (missing: 0). `byOrder` tells the start plan that a pool's ticket ranks with the
// work stream of its outcome, as a pool has no place in the list (src/router.mjs baseOf).
export function ranked(lanes = [], order = []) {
  if (!order?.length) return lanes;
  const at = new Map(order.map((id, i) => [id, order.length - i]));
  return lanes.map(l => ({ ...l, rank: at.get(l.id) ?? 0, byOrder: true }));
}

export function layoutOf(lanes = [], slots = 2, pools = [], order = []) {
  const problems = checkLanes(lanes, pools);
  if (problems.length) throw httpError(400, `lanes: ${problems.join('; ')}`, { details: problems });
  const key = lanes.find(l => !l.catchAll && !byLabel(l))?.key ?? 'repo';
  const sum = [...lanes, ...pools].reduce((n, x) => n + x.slots, 0);
  // Lanes by label share the machine total (slots).
  // cap: the machine total a lane may take at most, before the sum lowers it (the Settings field's top).
  const cap = lanes.some(byLabel) && slots > 0 ? slots : sum;
  return { key, lanes: ranked(lanes, order), pools, total: Math.min(cap, sum), cap };
}
