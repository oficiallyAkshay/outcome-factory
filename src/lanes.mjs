// Lanes and pools. A lane is a row: a filter (repositories or tracker teams) and a fixed slot count.
// One catch-all lane takes every outcome no other lane names. A pool runs some jobs (triage, review) for every lane.
// An outcome lives in one lane; its build tickets run there, its pool jobs run in their pool. The machine total is
// the sum of all slots.
//
// Lane modes, for moving work from another worker one lane at a time.
// live: the engine starts work. plan-only: it plans and records what it would start, and starts nothing. off: neither.
// A lane (or pool) without a mode is live. Going back is one setting: of lane <id> <mode>.
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { loadConfig, writeConfig } from './config.mjs';
import { assertValid, SCHEMAS } from './schema.mjs';

export const MODES = ['live', 'plan-only', 'off'];
export const modeOf = l => l.mode ?? 'live';
export const KEYS = ['repo', 'team'];
// The jobs a lane by jobs became a pool for, in the migration from lanes by jobs.
export const POOL_JOBS = ['review', 'triage'];

// A lane written before lanes were rows: it has min, max or rank and no slots.
// A row lane (key or values) with no slots is not legacy: it is a mistake, and checkLanes refuses it.
const LEGACY_MARKS = ['min', 'max', 'rank', 'outcomes', 'outcomeMax', 'aging', 'jobs'];
export const isLegacy = l => !('slots' in l) && !l.catchAll && (LEGACY_MARKS.some(k => l[k] !== undefined) || (l.key === undefined && l.values === undefined));

// Map lanes by jobs and outcomes (min, max, rank, outcome caps, aging) to rows and pools.
// A lane whose jobs are all review or triage becomes a pool with its max as slots. A lane that lists outcomes
// stays a lane by outcomes: it keeps its id, outcomes, jobs, mode, rank and min, and its max (at most the old
// machine total) as slots; lanes by outcomes share the old machine total. Every other lane folds into one
// catch-all lane, which keeps the first such lane's id and takes the old machine total less the pool slots
// (at least 1). Outcome caps and aging are dropped.
export function migrateLanes(lanes = [], slots = 2) {
  const pools = [], byOutcome = [], rest = [];
  for (const l of lanes) (l.jobs?.length && l.jobs.every(j => POOL_JOBS.includes(j)) ? pools : l.outcomes?.length ? byOutcome : rest).push(l);
  const mode = l => (l.mode && l.mode !== 'live' ? { mode: l.mode } : {});
  const P = pools.map(l => ({ id: l.id, jobs: [...l.jobs], slots: l.max ?? 1, ...mode(l) }));
  const inPools = P.reduce((n, p) => n + p.slots, 0);
  const O = byOutcome.map(l => ({ id: l.id, outcomes: [...l.outcomes], ...(l.jobs?.length ? { jobs: [...l.jobs] } : {}), slots: Math.min(l.max ?? slots, slots),
    ...(l.min ? { min: l.min } : {}), ...(l.rank !== undefined ? { rank: l.rank } : {}), ...mode(l) }));
  const modes = [...new Set(rest.map(modeOf))];
  const rank = O.length && rest.some(l => l.rank !== undefined) ? { rank: Math.max(...rest.map(l => l.rank ?? 0)) } : {};
  const L = rest.length ? [{ id: rest[0].id, catchAll: true, slots: Math.max(1, slots - inPools), ...rank, ...(modes.length === 1 ? mode(rest[0]) : {}) }] : [];
  return { lanes: [...O, ...L], pools: P };
}

// The keys a lane carries that no longer apply (outcome caps and aging), as `lane <id>: <key>`.
export const droppedKeys = (lanes = []) => lanes.flatMap(l => ['outcomeMax', 'aging'].filter(k => l[k] !== undefined).map(k => `lane ${l.id}: ${k}`));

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

// The layout the router reads: { key, lanes, pools, total }. Lanes by jobs are migrated first; a bad layout throws.
export function layoutOf(lanes = [], slots = 2, pools = []) {
  const m = lanes.some(isLegacy) ? migrateLanes(lanes, slots) : { lanes, pools };
  const problems = checkLanes(m.lanes, m.pools);
  if (problems.length) throw Object.assign(new Error(`lanes: ${problems.join('; ')}`), { status: 400, details: problems });
  const key = m.lanes.find(l => !l.catchAll)?.key ?? 'repo';
  const sum = [...m.lanes, ...m.pools].reduce((n, x) => n + x.slots, 0);
  // Lanes by outcomes share the machine total (slots); every other layout's total is the sum of its slots.
  const total = m.lanes.some(l => !l.catchAll && l.outcomes?.length) && slots > 0 ? Math.min(slots, sum) : sum;
  return { key, lanes: m.lanes, pools: m.pools, total };
}

// Set one lane's mode in the config file. The file is checked before it is written, and written whole.
export function setLaneMode(file, id, mode) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const lane = [...(raw.lanes ?? []), ...(raw.pools ?? [])].find(l => l.id === id);
  if (!lane) throw new Error(`no lane or pool ${id}`);
  lane.mode = mode;
  writeConfig(path, raw);
  return lane;
}

// Save lanes and pools to the config file (the page's lane editor). body: { key, lanes: [{ id, values, slots, catchAll? }],
// pools: [{ id, jobs, slots }] }. A lane or pool keeps its mode, description and abilities; a new id starts plan-only. Checked before it is written; written whole.
export function saveLanes(file, body) {
  const bad = (m, details) => { throw Object.assign(new Error(m), { status: 400 }, details ? { details } : {}); };
  if (!body || typeof body !== 'object') bad('body must be an object');
  const { key } = body;
  if (!KEYS.includes(key)) bad(`key must be one of ${KEYS.join(', ')}`);
  if (!Array.isArray(body.lanes)) bad('lanes must be a list');
  if (body.pools !== undefined && !Array.isArray(body.pools)) bad('pools must be a list');
  const path = file ? resolve(file) : null;
  const raw = path ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const old = Object.fromEntries([...(raw.lanes ?? []), ...(raw.pools ?? [])].map(x => [x.id, x]));
  // A lane by outcomes cannot be written as a row without losing its outcomes, rank, min and jobs, and its outcomes would have no lane.
  for (const l of raw.lanes ?? []) if (l.outcomes?.length) bad(`lane ${l.id} is a lane by outcomes: edit the config file, this editor would drop its outcomes`);
  // A lane or pool id the file does not hold yet (a new row or a rename) starts plan-only, so this door cannot skip the cutover
  // gate; going live is POST /api/lanes/:id. A file with no lanes yet (first setup) has nothing to gate.
  const fresh = id => !old[id] && Object.keys(old).length > 0;
  const keep = id => ({ ...Object.fromEntries(['description', 'abilities'].filter(k => old[id]?.[k] !== undefined).map(k => [k, old[id][k]])),
    ...(old[id]?.mode !== undefined ? { mode: old[id].mode } : fresh(id) ? { mode: 'plan-only' } : {}) });
  const lanes = body.lanes.map(l => {
    if (!l || typeof l.id !== 'string' || !l.id) bad('each lane needs an id');
    if (l.catchAll) return { id: l.id, catchAll: true, slots: l.slots, ...keep(l.id) };
    if (l.key !== undefined && l.key !== key) bad(`lanes mix key kinds: ${key} and ${l.key}; use one kind per install`);
    if (!Array.isArray(l.values) || !l.values.every(v => typeof v === 'string' && v)) bad(`lane ${l.id}: values must be a list of names`);
    return { id: l.id, key, values: [...l.values], slots: l.slots, ...keep(l.id) };
  });
  const pools = (body.pools ?? []).map(p => {
    if (!p || typeof p.id !== 'string' || !p.id) bad('each pool needs an id');
    if (!Array.isArray(p.jobs) || !p.jobs.every(j => typeof j === 'string' && j)) bad(`pool ${p.id}: jobs must be a list of job names`);
    return { id: p.id, jobs: [...p.jobs], slots: p.slots, ...keep(p.id) };
  });
  const problems = checkLanes(lanes, pools);
  if (problems.length) bad(problems.join('; '), problems);
  // The cutover gate (rule 8): a value or pool job that joins a lane or pool already live, and was not in a live one before, goes
  // live at once with no measured comparison. Refuse it: set the target plan-only first, then go live with POST /api/lanes/:id.
  const liveOld = new Set(), liveJobs = new Set();
  for (const l of raw.lanes ?? []) if (!l.catchAll && modeOf(l) === 'live' && l.key === key) for (const v of l.values ?? []) liveOld.add(v);
  for (const p of raw.pools ?? []) if (modeOf(p) === 'live') for (const j of p.jobs ?? []) liveJobs.add(j);
  if (Object.keys(old).length > 0) {
    const gate = [];
    for (const l of lanes) if (!l.catchAll && modeOf(l) === 'live') for (const v of l.values) if (!liveOld.has(v)) gate.push(`value ${v} joins live lane ${l.id}`);
    for (const p of pools) if (modeOf(p) === 'live') for (const j of p.jobs) if (!liveJobs.has(j)) gate.push(`job ${j} joins live pool ${p.id}`);
    // The other way in: a value or job that leaves a plan-only or off lane or pool (or one that is removed) falls to the live
    // catch-all lane, or runs live in the outcome's lane. Its effective mode goes live with no measured comparison. Refuse it too.
    const effValue = (ls, v) => { const l = ls.find(x => !x.catchAll && x.key === key && (x.values ?? []).includes(v)) ?? ls.find(x => x.catchAll); return l ? modeOf(l) : 'off'; };
    const effJob = (ps, j) => { const p = ps.find(x => (x.jobs ?? []).includes(j)); return p ? modeOf(p) : 'live'; };
    const values = new Set([...(raw.lanes ?? []), ...lanes].flatMap(l => (l.catchAll ? [] : l.values ?? [])));
    const jobs = new Set([...(raw.pools ?? []), ...pools].flatMap(p => p.jobs ?? []));
    for (const v of values) if (effValue(lanes, v) === 'live' && effValue(raw.lanes ?? [], v) !== 'live') gate.push(`value ${v} falls to a live lane`);
    for (const j of jobs) if (effJob(pools, j) === 'live' && effJob(raw.pools ?? [], j) !== 'live') gate.push(`job ${j} runs live`);
    if (gate.length) throw Object.assign(new Error(`cutover gate: ${gate.join('; ')}; set the lane or pool to plan-only first, then go live with POST /api/lanes/:id`),
      { status: 409, code: 'cutover_gate', details: gate });
  }
  if (path) {
    raw.lanes = lanes;
    raw.pools = pools;
    delete raw.slots; // the machine total is the sum of the slots
    try { assertValid('config', raw); } catch (e) { bad(e.message, e.errors); }
    writeConfig(path, raw);
  }
  return layoutOf(lanes, 0, pools);
}

// Watch the config file. On a change: load and check it, then hand it over. A bad file keeps the old config.
// The file is polled by its stat, so a file that an editor or setLaneMode replaces is still seen.
// The schema marks each top-level key x-reload: live (takes effect on the next tick), job (only job processes,
// which re-read the file, see it) or boot (needs a restart). restartKeys lists the changed keys that need more than a reload.
export function restartKeys(before, after, levels = ['job', 'boot']) {
  const props = SCHEMAS.config.properties;
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // Compare the config file as written: a loaded config renames limits to policy and holds the runbook and workflow
  // folders as parsed objects, so its own keys do not match the schema's.
  const raw = c => { try { return JSON.parse(c.text); } catch { return c; } };
  before = raw(before); after = raw(after);
  return Object.keys(props).filter(k => levels.includes(props[k]['x-reload']) && !same(before?.[k], after?.[k]));
}

// The loaded-config fields that come from a boot key (x-reload boot). A reload keeps these at the values the engine
// booted with, so the controller, the stray sweep, the pull cadence and the cutover gate agree with the running jobs
// until a restart. (The runbooks folder name is a boot key too, but the runbook files in it are live, so it is not pinned.)
export const BOOT_FIELDS = ['adapters', 'webhooks', 'cutover', 'cors', 'classes', 'policy', 'apiLimits', 'minFreeGb', 'port', 'db', 'web'];
export function bootView(pinned, next) {
  const out = { ...next };
  for (const k of BOOT_FIELDS) if (k in pinned) out[k] = pinned[k]; else delete out[k];
  return out;
}

// What the watcher compares: the stat of the config file and of every runbook and workflow file with the folder itself,
// so an edit to a runbook alone is seen too. A missing path counts as empty.
function signature(path) {
  const st = p => { try { const s = statSync(p); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return '-'; } };
  const parts = [st(path)];
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(path, 'utf8')); } catch {}
  for (const [key, dflt] of [['runbooks', 'runbooks'], ['workflows', 'workflows']]) {
    const dir = resolve(dirname(path), typeof cfg[key] === 'string' ? cfg[key] : dflt);
    parts.push(st(dir));
    try { for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) parts.push(f + st(join(dir, f))); } catch {}
  }
  return parts.join('|');
}

export function watchConfig(file, onChange, log = () => {}, { interval = 1000, debounce = 200, validate } = {}) {
  const path = resolve(file);
  let timer = null;
  let last = null;
  try { last = loadConfig(path); } catch {}
  let seen = signature(path);
  const reload = async () => {
    timer = null;
    try {
      const next = loadConfig(path);
      const bad = validate ? await validate(next) : [];
      if (bad.length) throw new Error(bad.join('; '));
      const keys = last ? restartKeys(last, next) : [];
      last = next;
      onChange(next);
      log(`config reloaded from ${path}`);
      for (const d of droppedKeys(next.lanes)) log(`config key dropped, no longer applies: ${d}`);
      for (const k of keys) log(`restart needed: ${k}`);
    }
    catch (e) { log(`config not reloaded, old config kept: ${e.message}`); }
  };
  const poll = setInterval(() => {
    const cur = signature(path);
    if (cur === seen) return;
    seen = cur;
    clearTimeout(timer);
    timer = setTimeout(reload, debounce);
  }, interval);
  return { close() { clearTimeout(timer); clearInterval(poll); } };
}
