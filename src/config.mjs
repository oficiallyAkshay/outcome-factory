// Load an install's config: settings, lanes, and the runbook slots (runbooks/*.json from the config repository).
// The engine ships no runbooks of its own.
import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { assertValid, SCHEMAS } from './schema.mjs';
import { layoutOf, checkLanes, KEYS, MODES, modeOf } from './lanes.mjs';
import { resolvePolicy } from './policy.mjs';

// The app's pages: an app-managed engine (OF_ENGINE_HOME) serves the page build the app installs beside it.
const installedWeb = () => process.env.OF_ENGINE_HOME ? join(dirname(resolve(process.env.OF_ENGINE_HOME)), 'web', 'current') : null;

// Defaults live once, in the config schema; every reader takes them from here.
export const DEFAULTS = Object.fromEntries(['port', 'slots'].map(k => [k, SCHEMAS.config.properties[k].default]));

// The port the engine listens on: OF_PORT (set by `serve --port` too, so job processes see it) over the file over the default.
const portOf = cfg => Number(process.env.OF_PORT || cfg.port || DEFAULTS.port);

// Every path an adapter takes is read against the config folder, as db is, so a service started with any working
// folder (launchd sets none) and a shell run from anywhere mean the same place. The agent's home defaults to it.
function resolveAdapterPaths(a = {}, base) {
  const at = v => (typeof v === 'string' ? resolve(base, v) : v);
  const out = { ...a };
  if (a.agent) { out.agent = { ...a.agent, home: at(a.agent.home ?? '.') }; for (const k of ['repo', 'cwd', 'worktrees']) if (a.agent[k] != null) out.agent[k] = at(a.agent[k]); }
  if (a.github?.cwd != null) out.github = { ...a.github, cwd: at(a.github.cwd) };
  if (a.repos) out.repos = Object.fromEntries(Object.entries(a.repos).map(([k, r]) => [k, r?.path != null ? { ...r, path: at(r.path) } : r]));
  return out;
}

// A job process passes { job: true }: it runs from the run's stored runbook snapshot, so a live runbook or workflow
// file that does not load is skipped with a warning instead of failing the job. Strict loading stays for the controller and `runbook check`.
export function loadConfig(file, { job = false } = {}) {
  const path = resolve(file);
  const base = dirname(path);
  const text = readFileSync(path, 'utf8');
  const cfg = assertValid('config', JSON.parse(text));
  const runbooks = Object.create(null); // a job named `constructor` is no runbook
  const dir = join(base, cfg.runbooks ?? 'runbooks');
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    let rb;
    try { rb = assertValid('runbook', JSON.parse(readFileSync(join(dir, f), 'utf8'))); } catch (e) { if (!job) throw e; console.error(`skipping runbook file ${f}: ${e.message}`); continue; }
    // An agent step's index file lives in the config folder; the agent runs elsewhere (a worktree), so the path is made absolute.
    for (const s of rb.steps) if (s.kind === 'agent' && s.index && !isAbsolute(s.index)) s.index = resolve(base, s.index);
    // Two files with one runbook id would overwrite each other without a word: refuse the file.
    if (rb.id in runbooks) { if (job) { console.error(`skipping runbook file ${f}: duplicate id ${rb.id}`); continue; } throw new Error(`duplicate runbook id ${rb.id} (in ${f})`); }
    runbooks[rb.id] = rb;
  }
  const workflows = Object.create(null);
  const wdir = join(base, cfg.workflows ?? 'workflows');
  if (existsSync(wdir)) for (const f of readdirSync(wdir).filter(f => f.endsWith('.json'))) {
    let wf;
    try { wf = assertValid('workflow', JSON.parse(readFileSync(join(wdir, f), 'utf8'))); } catch (e) { if (!job) throw e; console.error(`skipping workflow file ${f}: ${e.message}`); continue; }
    if (wf.id in workflows) { if (job) { console.error(`skipping workflow file ${f}: duplicate id ${wf.id}`); continue; } throw new Error(`duplicate workflow id ${wf.id} (in ${f})`); }
    // A workflow whose id is a runbook id would be dropped silently by the runbook of the same id.
    if (wf.id in runbooks) { if (job) { console.error(`skipping workflow file ${f}: id ${wf.id} is also a runbook id`); continue; } throw new Error(`workflow id ${wf.id} is also a runbook id (in ${f})`); }
    workflows[wf.id] = wf;
    // A workflow is a runbook made of other runbooks, so the runner treats it as one.
    // A workflow that files tickets files them first, in a durable step of its own.
    const file = wf.files?.length ? [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: wf.id } }] : [];
    runbooks[wf.id] = { id: wf.id, steps: [...file, ...wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r }))] };
  }
  // A value in two lanes or mixed key kinds refuse the file.
  const layout = layoutOf(cfg.lanes ?? [], cfg.slots ?? DEFAULTS.slots, cfg.pools ?? []);
  return { text, base, db: join(base, cfg.db ?? 'state/work.db'), snapshotCopyTo: cfg.snapshots?.copyTo ? resolve(base, cfg.snapshots.copyTo) : null, slots: layout.total, lanes: layout.lanes, pools: layout.pools, laneKey: layout.key, port: portOf(cfg), web: cfg.web ? resolve(base, cfg.web) : installedWeb(), paused: cfg.paused === true, minFreeGb: cfg.minFreeGb, adapters: resolveAdapterPaths(cfg.adapters, base), companions: cfg.companions ?? {}, guard: cfg.guard, tools: cfg.tools, code: cfg.code, update: cfg.update ?? {}, learn: cfg.learn ?? {}, strays: cfg.strays ?? {}, pullEverySeconds: cfg.pullEverySeconds, pullBackoffSeconds: cfg.pullBackoffSeconds, pullBackoffMaxMinutes: cfg.pullBackoffMaxMinutes, cors: cfg.cors ?? [], classes: cfg.classes, webhooks: cfg.webhooks ?? {}, cutover: { ...cfg.cutover, incumbent: cfg.cutover?.incumbent ? resolve(base, cfg.cutover.incumbent) : null }, screen: cfg.screen?.wordsFile ? { ...cfg.screen, wordsFile: resolve(base, cfg.screen.wordsFile) } : cfg.screen ?? {}, runbooks, workflows, policy: resolvePolicy(cfg.limits), apiLimits: apiLimits(cfg.api) };
}

// The settings the app's page reads and writes: paused and the companions (the helper program chosen for each
// role; null when none is set).
// The config text the engine validated, saved under a name of its content hash beside the config file (so the
// relative paths in it mean the same), and its path. A job loads this copy, never the live file: an edit that is
// half done, or one the engine has not accepted, then cannot fail or change a job. Only the serving engine removes older copies (prunePins), and never the one its jobs still use.
export function pinConfig(file, text) {
  const base = dirname(resolve(file));
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
  const path = join(base, `.config-${hash}.json`);
  if (!existsSync(path)) { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); }
  return { path, hash };
}

// Remove pinned copies older than an hour, except the paths in keep: the serving engine passes the copy its jobs
// still launch with (it stays on an old pin while a boot key differs). A CLI boot never calls this.
export function prunePins(file, keep) {
  const base = dirname(resolve(file));
  const kept = new Set(keep.map(k => resolve(k)));
  try {
    for (const f of readdirSync(base)) {
      const q = join(base, f);
      if (/^\.config-[0-9a-f]{16}\.json$/.test(f) && !kept.has(q) && Date.now() - statSync(q).mtimeMs > 3600_000) unlinkSync(q);
    }
  } catch {}
}

export const COMPANIONS = ['agent', 'logins', 'cleanup', 'resources'];
export function settings(file) {
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  return { paused: raw.paused === true, companions: Object.fromEntries(COMPANIONS.map(k => [k, raw.companions?.[k] ?? null])) };
}

// Change paused or companions in the config file: checked against the config schema first, then written whole
// through a rename, so the engine's reload never reads half a file. Any other key is refused (status 400).
export function saveSettings(file, change) {
  const bad = (m, details) => { throw Object.assign(new Error(m), { status: 400 }, details ? { details } : {}); };
  if (!change || typeof change !== 'object' || Array.isArray(change)) bad('body must be an object');
  const other = Object.keys(change).filter(k => !['paused', 'companions'].includes(k));
  if (other.length) bad(`unknown key: ${other.join(', ')}`);
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const next = { ...raw, ...change, ...(change.companions && { companions: { ...raw.companions, ...change.companions } }) };
  try { assertValid('config', next); } catch (e) { bad(e.message, e.errors); }
  writeConfig(file, next);
  return settings(file);
}

function writeConfig(file, raw) {
  const tmp = `${resolve(file)}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, resolve(file));
}

// The API's own request limits, in the milliseconds createApi takes; a key left out keeps createApi's default.
function apiLimits(a = {}) {
  const l = {};
  if (a.modelSeconds != null) l.model = a.modelSeconds * 1000;
  if (a.processSeconds != null) l.process = a.processSeconds * 1000;
  if (a.installMinutes != null) l.install = a.installMinutes * 60_000;
  if (a.busy != null) l.busy = a.busy;
  return l;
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
const BOOT_FIELDS = ['adapters', 'webhooks', 'cutover', 'cors', 'classes', 'policy', 'apiLimits', 'minFreeGb', 'port', 'db', 'web'];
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

export function watchConfig(file, onChange, log = () => {}, { interval = 1000, debounce = 200, validate, settled = () => {} } = {}) {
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
      settled(null);
      log(`config reloaded from ${path}`);
      for (const k of keys) log(`restart needed: ${k}`);
    }
    catch (e) { log(`config not reloaded, old config kept: ${e.message}`); settled(e); }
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
