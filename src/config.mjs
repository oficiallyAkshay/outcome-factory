import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertValid, SCHEMAS } from './schema.mjs';
import { layoutOf, checkLanes, withLanes, byLabel, KEYS, MODES } from './lanes.mjs';
import { resolvePolicy } from './policy.mjs';
import { httpError } from './http-error.mjs';
import { FILING_RUNBOOK } from './filing.mjs';
import { REPORT_RUNBOOK, REPORT_INDEX } from './report.mjs';
import { PROOF_RUNBOOK } from './proof-read.mjs';
import { POSTHOG_RUNBOOK, GROUP_INDEX } from './posthog-watch.mjs';

const installedWeb = () => process.env.OF_ENGINE_HOME ? join(dirname(resolve(process.env.OF_ENGINE_HOME)), 'web', 'current') : null;

// An earlier config listed a lane's outcomes in it (lanes[].outcomes). Membership is now each outcome's stream:<id> label
// (src/router.mjs), so a list is taken out before the schema reads the config and handed on as { stream: [ids] }: the serving engine
// writes each as a label once (src/unstick.mjs moveStreamLists) and then drops the lists from the file (dropStreamLists).
function takeStreamLists(raw) {
  const out = {};
  for (const l of Array.isArray(raw?.lanes) ? raw.lanes : []) {
    if (!l || !('outcomes' in l)) continue;
    if (!l.catchAll && Array.isArray(l.outcomes) && l.outcomes.length) out[l.id] = l.outcomes.filter(o => typeof o === 'string' && o);
    delete l.outcomes;
  }
  return out;
}

// The config file with every lane's outcomes list removed; false when it held none.
export function dropStreamLists(file) {
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  if (!(raw.lanes ?? []).some(l => l && 'outcomes' in l)) return false;
  takeStreamLists(raw);
  writeConfig(file, raw);
  return true;
}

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
  const parsed = JSON.parse(text), streamLists = takeStreamLists(parsed);
  const cfg = assertValid('config', parsed);
  const runbooks = readDir(join(base, cfg.runbooks ?? 'runbooks'), 'runbook', job);
  if (!runbooks[FILING_RUNBOOK.id]) runbooks[FILING_RUNBOOK.id] = structuredClone(FILING_RUNBOOK); // the filing-only run of an outcome with picks waiting (src/filing.mjs)
  // The PostHog watcher's look (src/posthog-watch.mjs); its group step reads the config's index/group.md, else the engine's own copy.
  if (!runbooks[POSTHOG_RUNBOOK.id]) {
    const rb = runbooks[POSTHOG_RUNBOOK.id] = structuredClone(POSTHOG_RUNBOOK), own = join(base, GROUP_INDEX);
    rb.steps.find(s => s.kind === 'agent').index = existsSync(own) ? own : fileURLToPath(new URL(`../template/${GROUP_INDEX}`, import.meta.url));
  }
  // The done report of a closed outcome (src/report.mjs): the config's index/report.md, else the engine's own copy.
  if (!runbooks[REPORT_RUNBOOK.id]) {
    const rb = runbooks[REPORT_RUNBOOK.id] = structuredClone(REPORT_RUNBOOK), own = join(base, REPORT_INDEX);
    rb.steps.find(s => s.kind === 'agent').index = existsSync(own) ? own : fileURLToPath(new URL(`../template/${REPORT_INDEX}`, import.meta.url));
  }
  // The proof check of an outcome's due proofs (src/proof-read.mjs): each agent step reads the config's index file
  // (index/proof-check.md, index/proof-why.md), else the engine's own copy.
  if (!runbooks[PROOF_RUNBOOK.id]) {
    const rb = runbooks[PROOF_RUNBOOK.id] = structuredClone(PROOF_RUNBOOK);
    for (const s of rb.steps.filter(x => x.kind === 'agent')) { const own = join(base, s.index); s.index = existsSync(own) ? own : fileURLToPath(new URL(`../template/${s.index}`, import.meta.url)); }
  }
  for (const rb of Object.values(runbooks)) for (const s of rb.steps) if (s.kind === 'agent' && s.index) s.index = resolve(base, s.index);
  const workflows = readDir(join(base, cfg.workflows ?? 'workflows'), 'workflow', job, runbooks);
  for (const wf of Object.values(workflows)) {
    const file = wf.files?.length ? [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: wf.id } }] : [];
    runbooks[wf.id] = { id: wf.id, steps: [...file, ...wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r }))] };
  }
  const layout = layoutOf(withLanes(cfg.lanes), cfg.slots ?? DEFAULTS.slots, cfg.pools ?? []);
  return {
    ...cfg, text, base, runbooks, workflows, streamLists,
    db: join(base, cfg.db ?? 'state/work.db'),
    snapshotCopyTo: cfg.snapshots?.copyTo ? resolve(base, cfg.snapshots.copyTo) : null,
    slots: layout.total, machineSlots: layout.cap, lanes: layout.lanes, pools: layout.pools, laneKey: layout.key,
    port: portOf(cfg),
    web: cfg.web ? resolve(base, cfg.web) : installedWeb(),
    paused: cfg.paused === true,
    adapters: resolveAdapterPaths(cfg.adapters, base),
    companions: cfg.companions ?? {},
    filing: cfg.filing ?? {},
    update: cfg.update ?? {}, learn: cfg.learn ?? {}, strays: cfg.strays ?? {},
    cors: cfg.cors ?? [], proxy: cfg.proxy ?? {}, webhooks: cfg.webhooks ?? {},
    screen: cfg.screen?.wordsFile ? { ...cfg.screen, wordsFile: resolve(base, cfg.screen.wordsFile), wordsSources: (cfg.screen.wordsSources ?? []).map(s => resolve(base, s)) } : cfg.screen ?? {},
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
  raw.lanes = withLanes(raw.lanes); // the default workstream is written on its first change
  const lane = [...raw.lanes, ...(raw.pools ?? [])].find(l => l.id === id);
  if (!lane) throw new Error(`no lane or pool ${id}`);
  lane.mode = mode;
  writeConfig(path, raw);
  return lane;
}

// POST /api/lanes/:id { slots }: one lane's or pool's slots. The config reload brings it to the scheduler with no restart.
export function setLaneSlots(file, id, slots) {
  if (!Number.isInteger(slots) || slots < 0 || slots > 1000) throw httpError(400, 'slots must be a whole number, 0 to 1000');
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  raw.lanes = withLanes(raw.lanes); // the default workstream is written on its first change
  const lane = [...raw.lanes, ...(raw.pools ?? [])].find(l => l.id === id);
  if (!lane) throw httpError(404, `no lane or pool ${id}`);
  lane.slots = slots;
  writeConfig(path, raw);
  return layoutOf(raw.lanes, raw.slots ?? DEFAULTS.slots, raw.pools ?? []);
}

// PUT /api/config/slots { total, remote }: the machine total and the remote slots (adapters.agent.remoteSlots.slots), checked
// together and written in one write. The config reload brings both to the placing rule with no restart. A refused body writes
// nothing. Answers the new counts and the remote settings as written (null with none).
export function setSlotCounts(file, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');
  const other = Object.keys(body).filter(k => !['total', 'remote'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  const { total, remote } = body;
  if (!Number.isInteger(total) || !Number.isInteger(remote)) throw httpError(400, 'total and remote must be whole numbers');
  if (total < 1 || total > 1000) throw httpError(400, 'total must be 1 to 1000');
  if (remote < 0) throw httpError(400, 'remote must be 0 or more');
  if (remote > total) throw httpError(400, 'remote must be at most total');
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const far = raw.adapters?.agent?.remoteSlots;
  if (remote > 0 && !far) throw httpError(409, 'the config names no remote slots (adapters.agent.remoteSlots with its cmd)');
  // Lanes with slots of their own set the total by their sum; only lanes by label share the machine total this writes.
  const layout = layoutOf(withLanes(raw.lanes), total, raw.pools ?? []);
  if (layout.total !== total) throw httpError(409, `the lanes' own slots set the machine total to ${layout.total}: change them (POST /api/lanes/:id), or send total ${layout.total}`);
  raw.slots = total;
  if (far) far.slots = remote;
  try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  writeConfig(path, raw);
  return { total, remote: far ? remote : 0, local: total - (far ? remote : 0), layout, remoteSlots: far ?? null };
}

// PUT /api/config/models { build, review, check, judge, plan, interpret, default }: the model of each kind of job
// (adapters.agent.models; `default` is adapters.agent.model). Only the named ones change; null takes one out. A refused body
// writes nothing. Answers the models as written.
export const MODEL_JOBS = ['build', 'review', 'check', 'judge', 'plan', 'interpret'];
export const modelsOf = agent => ({ ...(agent?.model && { default: agent.model }), ...agent?.models });
export function setModelChoices(file, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) throw httpError(400, 'body must name at least one job and its model');
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const agent = raw.adapters?.agent;
  if (!agent) throw httpError(409, 'the config names no agent (adapters.agent)');
  const models = { ...agent.models };
  for (const [job, model] of Object.entries(body)) {
    if (job !== 'default' && !MODEL_JOBS.includes(job)) throw httpError(400, `unknown job: ${job}; use ${[...MODEL_JOBS, 'default'].join(', ')}`);
    if (model !== null && !(typeof model === 'string' && model.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/.test(model))) throw httpError(400, `${job} must be a model name, or null`);
    if (job === 'default') { if (model === null) delete agent.model; else agent.model = model; }
    else if (model === null) delete models[job]; else models[job] = model;
  }
  if (Object.keys(models).length) agent.models = models; else delete agent.models;
  try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  writeConfig(path, raw);
  return agent;
}

// PUT /api/lanes/order { ids }: the order the app lists the work streams in, every lane id once. Only laneOrder is written, so
// every field of every lane stays, lanes by label too.
export function saveLaneOrder(file, body) {
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw httpError(400, 'ids must be a list of lane ids');
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const known = withLanes(raw.lanes).map(l => l.id);
  const problems = [
    ...ids.filter((id, i) => ids.indexOf(id) !== i).map(id => `lane ${id} is named twice`),
    ...ids.filter(id => !known.includes(id)).map(id => `no lane ${id}`),
    ...known.filter(id => !ids.includes(id)).map(id => `lane ${id} is missing`),
  ];
  if (problems.length) throw httpError(400, problems.join('; '), { details: problems });
  raw.laneOrder = ids;
  writeConfig(path, raw);
  return ids;
}

export function saveLanes(file, body) {
  const path = resolve(file);
  if (!KEYS.includes(body?.key)) throw httpError(400, `key must be one of ${KEYS.join(', ')}`);
  if (!Array.isArray(body.lanes)) throw httpError(400, 'lanes must be a list');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const old = Object.fromEntries([...(raw.lanes ?? []), ...(raw.pools ?? [])].map(x => [x.id, x]));
  // A lane by label (no key) cannot be written as a row: the editor would give it a key, and drop its rank, min and jobs.
  for (const l of raw.lanes ?? []) if (byLabel(l)) throw httpError(400, `lane ${l.id} is a lane by label: edit the config file, this editor would drop its rank, min and jobs`);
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

// PUT /api/statuses: the tracker's status overrides (adapters.tracker.states) replaced by the body, which holds only what
// differs from the adapter's defaults. `in`: a status name to a meaning; `out`: a write to a status name, or null for none.
const WRITE_STAGES = ['ready', 'running', 'waiting', 'done', 'stopped'];
export function saveStates(file, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');
  const other = Object.keys(body).filter(k => !['in', 'out'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  const badOut = Object.entries(body.out ?? {}).filter(([k, v]) => !WRITE_STAGES.includes(k) || !(v === null || (typeof v === 'string' && v.trim())));
  if (badOut.length) throw httpError(400, `out takes ${WRITE_STAGES.join(', ')}, each a status name or null: ${badOut.map(([k]) => k).join(', ')}`);
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const t = raw.adapters?.tracker;
  if (!t || t.kind === 'local') throw httpError(409, 'the config names no outside tracker');
  const states = Object.fromEntries(['in', 'out'].filter(k => Object.keys(body[k] ?? {}).length).map(k => [k, body[k]]));
  if (Object.keys(states).length) t.states = states; else delete t.states;
  try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  writeConfig(file, raw);
  return states;
}

// The answer to the engine's question about a status nothing maps (src/controller.mjs): one `in` override added to those saved.
export function saveStatus(file, name, meaning) {
  const { in: had = {}, out = {} } = JSON.parse(readFileSync(resolve(file), 'utf8')).adapters?.tracker?.states ?? {};
  return saveStates(file, { in: { ...had, [name]: meaning }, out });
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
// One level deeper, a live part is left out added or removed too (adapters.tracker.states: the status overrides, which the
// tracker takes at once, PUT /api/statuses).
function restOf(schema, v, a, b, deep = false) {
  if (!v || typeof v !== 'object') return v;
  const parts = liveParts(schema).filter(p => deep || (a?.[p] !== undefined && b?.[p] !== undefined));
  const out = { ...v };
  for (const p of parts) delete out[p];
  for (const [p, sub] of Object.entries(schema.properties ?? {})) if (out[p] && typeof out[p] === 'object' && liveParts(sub).length) out[p] = restOf(sub, out[p], a?.[p], b?.[p], true);
  return out;
}

// A reload whose adapters.repos drops a repository that still has open tickets would leave those tickets with no job (they fall
// back to stage new and their running work is cancelled), so it is refused: one problem names each such repository and its count.
// A repository with no open ticket may leave. open: { <repo>: count of open tickets } (db.openRepos).
export function droppedRepos(before, after, open = {}) {
  if (!before || !after) return [];
  const gone = Object.keys(before).filter(r => !Object.hasOwn(after, r) && open[r] > 0);
  return gone.length ? [`adapters.repos drops ${gone.map(r => `${r} (${open[r]} open ticket${open[r] === 1 ? '' : 's'})`).join(', ')}: a reload that leaves open tickets with no job is refused`] : [];
}

// A reload keeps the fields of boot keys at the values the engine booted with, so the controller, the stray sweep
// and the pull cadence agree with the running jobs until a restart. (The runbooks folder name is a boot key too, but
// the runbook files in it are live, so it is not pinned.)
const BOOT_FIELDS = ['adapters', 'webhooks', 'cors', 'proxy', 'classes', 'policy', 'apiLimits', 'minFreeGb', 'port', 'db', 'web'];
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

export function watchConfig(file, onChange, log = () => {}, { interval = 1000, debounce = 200, grace = 30_000, validate, settled = () => {} } = {}) {
  const path = resolve(file);
  let timer = null, graceTimer = null; // a refusal is a fault only once it has lasted the grace: a writer's half-finished file mends itself inside it
  let last = null, failure = null;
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
      clearTimeout(graceTimer); graceTimer = null;
      settled(null);
      log(`config reloaded from ${path}${keys.map(k => `; restart needed: ${k}`).join('')}`); // one line a reload, kept or refused
    }
    catch (e) { log(`config not reloaded, old config kept: ${String(e.message).replace(/\s*\n\s*/g, ' ')}`);
      if (grace <= 0) settled(e);
      else if (!graceTimer) { graceTimer = setTimeout(() => { graceTimer = null; settled(failure); }, grace); graceTimer.unref?.(); }
      failure = e;
    }
  };
  const poll = setInterval(() => {
    const cur = signature(path);
    if (cur === seen) return;
    seen = cur;
    clearTimeout(timer);
    timer = setTimeout(reload, debounce);
  }, interval);
  return { close() { clearTimeout(timer); clearTimeout(graceTimer); clearInterval(poll); } };
}

// `proof canary --use <repository>`: marks one adapters.repos entry (by its name or its github owner/name) as the canary and clears the mark
// on every other entry. A "proofCanary" key would outrank the mark, so it is removed. Returns the marked entry's name.
export function setCanary(file, repo) {
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const repos = Object.entries(raw.adapters?.repos ?? {});
  const hit = repos.find(([name, r]) => name === repo || r?.github === repo);
  if (!hit) throw new Error(`${repo} is not in adapters.repos: add it before it can be the canary`);
  for (const [, r] of repos) delete r.canary;
  hit[1].canary = true;
  delete raw.proofCanary;
  writeConfig(path, raw);
  return hit[0];
}

// The canary repository of a config: "proofCanary" names it; with none, the repository of adapters.repos marked "canary": true.
// Returns { canary: { repo, stream }, name } (name null when the repository is not in adapters.repos), or null when none is set.
export function canaryTarget(cfg) {
  const repos = Object.entries(cfg?.adapters?.repos ?? {});
  if (cfg?.proofCanary) return { canary: cfg.proofCanary, name: repos.find(([, r]) => r?.github === cfg.proofCanary.repo)?.[0] ?? null };
  const marked = repos.find(([, r]) => r?.canary);
  return marked ? { canary: { repo: marked[1].github }, name: marked[0] } : null;
}
