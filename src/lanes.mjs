// Lanes and pools. A lane is a row: a filter (repositories or tracker teams) and a fixed slot count.
// One catch-all lane takes every outcome no other lane names. A pool runs some jobs (triage, review) for every lane.
// An outcome lives in one lane; its build tickets run there, its pool jobs run in their pool. The machine total is
// the sum of all slots.
//
// Lane modes, for moving work from another worker one lane at a time.
// live: the engine starts work. plan-only: it plans and records what it would start, and starts nothing. off: neither.
// A lane (or pool) without a mode is live. Going back is one setting: of lane <id> <mode>.

export const MODES = ['live', 'plan-only', 'off'];
export const modeOf = l => l.mode ?? 'live';
export const KEYS = ['repo', 'team'];

// The problems with a set of lanes and pools; an empty list means it is good.
export function checkLanes(lanes = [], pools = []) {
  const out = [];
  const kinds = [...new Set(lanes.filter(l => !l.catchAll && (l.values || !l.outcomes)).map(l => l.key))];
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
  const home = {};
  for (const l of lanes) for (const o of l.catchAll ? [] : l.outcomes ?? []) {
    if (home[o] && home[o] !== l.id) out.push(`outcome ${o} is in lanes ${home[o]} and ${l.id}`);
    home[o] = l.id;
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

// The layout the router reads: { key, lanes, pools, total }. A bad layout throws.
export function layoutOf(lanes = [], slots = 2, pools = []) {
  const problems = checkLanes(lanes, pools);
  if (problems.length) throw Object.assign(new Error(`lanes: ${problems.join('; ')}`), { status: 400, details: problems });
  const key = lanes.find(l => !l.catchAll)?.key ?? 'repo';
  const sum = [...lanes, ...pools].reduce((n, x) => n + x.slots, 0);
  // Lanes by outcomes share the machine total (slots); every other layout's total is the sum of its slots.
  const total = lanes.some(l => !l.catchAll && l.outcomes?.length) && slots > 0 ? Math.min(slots, sum) : sum;
  return { key, lanes, pools, total };
}
