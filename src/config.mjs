import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { assertValid, SCHEMAS } from './schema.mjs';
import { layoutOf, checkLanes, KEYS, MODES } from './lanes.mjs';
import { resolvePolicy } from './policy.mjs';
import { httpError } from './http-error.mjs';
import { FILING_RUNBOOK } from './filing.mjs';

const installedWeb = () => process.env.OF_ENGINE_HOME ? join(dirname(resolve(process.env.OF_ENGINE_HOME)), 'web', 'current') : null;

export const DEFAULTS = Object.fromEntries(['port', 'slots'].map(k => [k, SCHEMAS.config.properties[k].default]));

// OF_PORT (set by `serve --port` too, so job processes see it) wins over the file.
const portOf = cfg => Number(process.env.OF_PORT || cfg.port || DEFAULTS.port);

// Adapter paths are read against the config folder, so a service with no working folder (launchd sets none) and a
// shell run from anywhere mean the same place. The agent's home defaults to it.
function resolveAdapterPaths(a = {}, base) {
  const at = v => (typeof v === 'string' ? resolve(base, v) : v);
  const out = { ...a };
  if (a.agent) { out.agent = { ...a.agent, home: at(a.agent.home ?? '.') }; for (const k of ['repo', 'cwd', 'worktrees']) if (a.agent[k] != null) out.agent[k] = at(a.agent[k]); }
  if (a.github?.cwd != null) out.github = { ...a.github, cwd: at(a.github.cwd) };
  if (a.repos) out.repos = Object.fromEntries(Object.entries(a.repos).map(([k, r]) => [k, r?.path != null ? { ...r, path: at(r.path) } : r]));
  return out;
}

// A job process (job: true) runs from the run's stored runbook snapshot, so it skips a file that does not load and the
// controller refuses it.
function readDir(dir, schema, job, taken = {}) {
  const out = Object.create(null); // an id `constructor` is no runbook
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    try {
      const x = assertValid(schema, JSON.parse(readFileSync(join(dir, f), 'utf8')));
      if (x.id in out) throw new Error(`duplicate ${schema} id ${x.id} (in ${f})`);
      if (x.id in taken) throw new Error(`${schema} id ${x.id} is also a runbook id (in ${f})`);
      out[x.id] = x;
    } catch (e) {
      if (!job) throw e;
      console.error(`skipping ${schema} file ${f}: ${e.message}`);
    }
  }
  return out;
}

export function loadConfig(file, { job = false } = {}) {
  const path = resolve(file);
  const base = dirname(path);
  const text = readFileSync(path, 'utf8');
  const cfg = assertValid('config', JSON.parse(text));
  const runbooks = readDir(join(base, cfg.runbooks ?? 'runbooks'), 'runbook', job);
  if (!runbooks[FILING_RUNBOOK.id]) runbooks[FILING_RUNBOOK.id] = structuredClone(FILING_RUNBOOK); // the filing-only run of an outcome with picks waiting (src/filing.mjs)
  for (const rb of Object.values(runbooks)) for (const s of rb.steps) if (s.kind === 'agent' && s.index) s.index = resolve(base, s.index);
  const workflows = readDir(join(base, cfg.workflows ?? 'workflows'), 'workflow', job, runbooks);
  for (const wf of Object.values(workflows)) {
    const file = wf.files?.length ? [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: wf.id } }] : [];
    runbooks[wf.id] = { id: wf.id, steps: [...file, ...wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r }))] };
  }
  const layout = layoutOf(cfg.lanes ?? [], cfg.slots ?? DEFAULTS.slots, cfg.pools ?? []);
  return {
    ...cfg, text, base, runbooks, workflows,
    db: join(base, cfg.db ?? 'state/work.db'),
    snapshotCopyTo: cfg.snapshots?.copyTo ? resolve(base, cfg.snapshots.copyTo) : null,
    slots: layout.total, lanes: layout.lanes, pools: layout.pools, laneKey: layout.key,
    port: portOf(cfg),
    web: cfg.web ? resolve(base, cfg.web) : installedWeb(),
    paused: cfg.paused === true,
    adapters: resolveAdapterPaths(cfg.adapters, base),
    companions: cfg.companions ?? {},
    filing: cfg.filing ?? {},
    update: cfg.update ?? {}, learn: cfg.learn ?? {}, strays: cfg.strays ?? {},
    cors: cfg.cors ?? [], webhooks: cfg.webhooks ?? {},
    screen: cfg.screen?.wordsFile ? { ...cfg.screen, wordsFile: resolve(base, cfg.screen.wordsFile) } : cfg.screen ?? {},
    policy: resolvePolicy(cfg.limits),
    apiLimits: apiLimits(cfg.api),
  };
}

// The validated config text, saved under its content hash beside the config file (so relative paths mean the same).
// A job loads this copy, never the live file: an edit that is half done, or one the engine has not accepted, cannot
// fail or change a job.
export function pinConfig(file, text) {
  const base = dirname(resolve(file));
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
  const path = join(base, `.config-${hash}.json`);
  if (!existsSync(path)) { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); }
  return { path, hash };
}

// Only the serving engine prunes, and never the copy its jobs still launch with (it stays on an old pin while a boot key differs).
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

export function saveSettings(file, change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw httpError(400, 'body must be an object');
  const other = Object.keys(change).filter(k => !['paused', 'companions'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const next = { ...raw, ...change, ...(change.companions && { companions: { ...raw.companions, ...change.companions } }) };
  try { assertValid('config', next); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  writeConfig(file, next);
  return settings(file);
}

function writeConfig(file, raw) {
  const tmp = `${resolve(file)}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, resolve(file));
}

function apiLimits(a = {}) {
  const l = {};
  if (a.modelSeconds != null) l.model = a.modelSeconds * 1000;
  if (a.processSeconds != null) l.process = a.processSeconds * 1000;
  if (a.installMinutes != null) l.install = a.installMinutes * 60_000;
  if (a.busy != null) l.busy = a.busy;
  return l;
}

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

export function saveLanes(file, body) {
  const path = resolve(file);
  if (!KEYS.includes(body?.key)) throw httpError(400, `key must be one of ${KEYS.join(', ')}`);
  if (!Array.isArray(body.lanes)) throw httpError(400, 'lanes must be a list');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const old = Object.fromEntries([...(raw.lanes ?? []), ...(raw.pools ?? [])].map(x => [x.id, x]));
  // A lane by outcomes cannot be written as a row without losing its outcomes, rank, min and jobs, and its outcomes would have no lane.
  for (const l of raw.lanes ?? []) if (l.outcomes?.length) throw httpError(400, `lane ${l.id} is a lane by outcomes: edit the config file, this editor would drop its outcomes`);
  const keep = id => Object.fromEntries(['description', 'abilities', 'mode'].filter(k => old[id]?.[k] !== undefined).map(k => [k, old[id][k]]));
  const other = body.lanes.find(l => l?.key !== undefined && l.key !== body.key);
  if (other) throw httpError(400, `lanes mix key kinds: ${body.key} and ${other.key}; use one kind per install`);
  raw.lanes = body.lanes.map(l => ({ id: l?.id, ...(l?.catchAll ? { catchAll: true } : { key: body.key, values: l?.values }), slots: l?.slots, ...keep(l?.id) }));
  raw.pools = (body.pools ?? []).map(p => ({ id: p?.id, jobs: p?.jobs, slots: p?.slots, ...keep(p?.id) }));
  delete raw.slots; // the machine total is the sum of the slots
  try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  const problems = checkLanes(raw.lanes, raw.pools);
  if (problems.length) throw httpError(400, problems.join('; '), { details: problems });
  writeConfig(path, raw);
  return layoutOf(raw.lanes, 0, raw.pools);
}

// The status overrides (PUT /api/statuses): only what differs from the adapter's defaults is stored, in adapters.tracker.states.
// `in`: a tracker status to open, held, closed or cancelled; `out`: an engine stage to a tracker status name, or null to write none.
const MEANS = ['open', 'held', 'closed', 'cancelled'], WRITES = ['ready', 'running', 'waiting', 'done', 'stopped'];
export function saveStates(file, body) {
  const path = resolve(file), raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['in', 'out'].includes(k))) throw httpError(400, 'body must be { in, out }');
  const inn = body.in ?? {}, out = body.out ?? {};
  const bad = [...Object.entries(inn).filter(([k, v]) => !k.trim() || !MEANS.includes(v)).map(([k]) => `in.${k} must be one of ${MEANS.join(', ')}`),
    ...Object.entries(out).filter(([k, v]) => !WRITES.includes(k) || !(v === null || (typeof v === 'string' && v.trim()))).map(([k]) => `out.${k}: a stage of ${WRITES.join(', ')} to a status name or null`)];
  if (bad.length) throw httpError(400, bad.join('; '), { details: bad });
  if (!raw.adapters?.tracker || raw.adapters.tracker.kind === 'local') throw httpError(409, 'no outside tracker in the config');
  raw.adapters.tracker.states = { ...(Object.keys(inn).length ? { in: inn } : {}), ...(Object.keys(out).length ? { out } : {}) };
  try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  writeConfig(path, raw);
  return raw.adapters.tracker.states;
}

export function restartKeys(before, after, levels = ['job', 'boot']) {
  const props = SCHEMAS.config.properties;
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // A loaded config renames limits to policy and holds the runbook and workflow folders as parsed objects, so compare the file text.
  const raw = c => { try { return JSON.parse(c.text); } catch { return c; } };
  before = raw(before); after = raw(after);
  return Object.keys(props).filter(k => levels.includes(props[k]['x-reload']) && !same(...[before?.[k], after?.[k]].map(v => restOf(props[k], v, before?.[k], after?.[k]))));
}

// A part the schema marks live inside a restart key (adapters.repos) is left out of the compare when both sides hold it: the
// engine applies it at once (liveParts). Added or removed whole, it still needs a restart.
const liveParts = schema => Object.keys(schema.properties ?? {}).filter(p => schema.properties[p]['x-reload'] === 'live');
// A live part one level further down (adapters.tracker.states) is applied at once even when added or removed whole.
function restOf(schema, v, a, b, deep = false) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const out = { ...v };
  for (const p of liveParts(schema)) if (deep ? a?.[p] !== undefined || b?.[p] !== undefined : a?.[p] !== undefined && b?.[p] !== undefined) delete out[p];
  for (const [p, sub] of Object.entries(schema.properties ?? {})) if (!deep && sub.properties && out[p] && typeof out[p] === 'object') out[p] = restOf(sub, out[p], a?.[p], b?.[p], true);
  return out;
}

// A reload keeps the fields of boot keys at the values the engine booted with, so the controller, the stray sweep
// and the pull cadence agree with the running jobs until a restart. (The runbooks folder name is a boot key too, but
// the runbook files in it are live, so it is not pinned.)
const BOOT_FIELDS = ['adapters', 'webhooks', 'cors', 'classes', 'policy', 'apiLimits', 'minFreeGb', 'port', 'db', 'web'];
export function bootView(pinned, next) {
  const out = { ...next };
  for (const k of BOOT_FIELDS) if (k in pinned) out[k] = pinned[k]; else delete out[k];
  return out;
}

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
