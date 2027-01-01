import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertValid, SCHEMAS } from './schema.mjs';
import { layoutOf, checkLanes, withLanes, byLabel, nameFaults, KEYS, MODES } from './lanes.mjs';
import { resolvePolicy } from './policy.mjs';
import { httpError } from './http-error.mjs';
import { WRITE_STAGES } from './stage.mjs';
import { takesAddress } from './burst.mjs';
import { knownNeed } from './needs.mjs';
import { FILING_RUNBOOK } from './filing.mjs';
import { REPORT_RUNBOOK, REPORT_INDEX } from './report.mjs';
import { PROOF_RUNBOOK } from './proof-read.mjs';
import { WAITING_RUNBOOK, indexFile as waitingIndex } from './waiting.mjs';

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
  return !!editConfig(file, raw => {
    if (!(raw.lanes ?? []).some(l => l && 'outcomes' in l)) return false;
    takeStreamLists(raw);
  });
}

export const DEFAULTS = Object.fromEntries(['port', 'slots', 'sideJobs'].map(k => [k, SCHEMAS.config.properties[k].default]));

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
import { currentDesign } from './design-gate.mjs';
const DESIGN_FILE = fileURLToPath(new URL('../template/runbooks/design.json', import.meta.url));
const AUDIT_FILE = fileURLToPath(new URL('../template/runbooks/audit.json', import.meta.url));
const TEMPLATE_DIR = fileURLToPath(new URL('../template/', import.meta.url));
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

// The proof canary is gone: an old config that still holds "proofCanary", or "canary" on a repository of adapters.repos, loads and the key is ignored.
export function dropRetired(raw) {
  delete raw?.proofCanary;
  for (const r of Object.values(raw?.adapters?.repos ?? {})) if (r && typeof r === 'object') delete r.canary;
  return raw;
}

export function loadConfig(file, { job = false } = {}) {
  const path = resolve(file);
  const base = dirname(path);
  const text = readFileSync(path, 'utf8');
  const parsed = dropRetired(JSON.parse(text)), streamLists = takeStreamLists(parsed);
  const cfg = assertValid('config', parsed);
  const runbooks = readDir(join(base, cfg.runbooks ?? 'runbooks'), 'runbook', job);
  if (!runbooks[FILING_RUNBOOK.id]) runbooks[FILING_RUNBOOK.id] = structuredClone(FILING_RUNBOOK); // the filing-only run of an outcome with picks waiting (src/filing.mjs)
  // The done report of a closed outcome (src/report.mjs): index/report.md, the same way.
  if (!runbooks[REPORT_RUNBOOK['id']]) {
    const rb = runbooks[REPORT_RUNBOOK['id']] = structuredClone(REPORT_RUNBOOK);
    rb.steps.find(s => s.kind === 'agent').index = join(base, REPORT_INDEX);
  }
  // The proof check of an outcome's due proofs (src/proof-read.mjs): each agent step reads its index file
  // (index/proof-check.md, index/proof-why.md), the same way.
  if (!runbooks[PROOF_RUNBOOK.id]) {
    const rb = runbooks[PROOF_RUNBOOK.id] = structuredClone(PROOF_RUNBOOK);
    for (const s of rb.steps.filter(x => x.kind === 'agent')) s.index = join(base, s.index);
  }
  // What each proof line that is not met waits on (src/waiting.mjs): the board's own index/waiting.md, else the engine's copy, so a board
  // installed before the job runs it too.
  if (!runbooks[WAITING_RUNBOOK.id]) {
    const rb = runbooks[WAITING_RUNBOOK.id] = structuredClone(WAITING_RUNBOOK);
    rb.steps.find(s => s.kind === 'agent').index = waitingIndex(base, TEMPLATE_DIR);
  }
  // The design method (template/runbooks/design.json): a board whose runbooks folder never got the file (an install older than the
  // method) still runs it, from the engine's own copy; its agent steps read the shipped index files the same way. So does a board whose
  // own design.json is older and checks no built page: run as it is, it ends a ticket done with nothing built. Its file stays as it is.
  if (!currentDesign(runbooks.design)) {
    try {
      runbooks.design = assertValid('runbook', JSON.parse(readFileSync(DESIGN_FILE, 'utf8')));
      // The index files come from the engine's own template folder: an older board's index folder holds none of the design files, so a
      // path under the board would name files that are not there and every design step would fail to start.
      for (const s of runbooks.design.steps) if (s.kind === 'agent' && s.index) s.index = join(TEMPLATE_DIR, s.index);
    } catch (e) { if (!job) throw e; console.error(`skipping the shipped design runbook: ${e.message}`); }
  }
  // The audit method (template/runbooks/audit.json): a board whose runbooks folder holds no valid audit still runs it, from the engine's
  // own copy and its own index file. A board's own audit.json wins.
  if (!runbooks.audit) {
    try {
      runbooks.audit = assertValid('runbook', JSON.parse(readFileSync(AUDIT_FILE, 'utf8')));
      for (const s of runbooks.audit.steps) if (s.kind === 'agent' && s.index) s.index = join(TEMPLATE_DIR, s.index);
    } catch (e) { if (!job) throw e; console.error(`skipping the shipped audit runbook: ${e.message}`); }
  }
  // The design job's quick check is the build job's, until the design runbook names its own.
  const quick = rb => rb?.steps.find(s => s.run === 'repo.check');
  const own = quick(runbooks.design), shared = quick(runbooks.build);
  if (own?.command === 'true' && shared) Object.assign(own, { command: shared.command, ...(shared.timeout && { timeout: shared.timeout }), ...(shared.cwd && { cwd: shared.cwd }) });
  for (const rb of Object.values(runbooks)) for (const s of rb.steps) if (s.kind === 'agent' && s.index) s.index = resolve(base, s.index);
  const workflows = readDir(join(base, cfg.workflows ?? 'workflows'), 'workflow', job, runbooks);
  for (const wf of Object.values(workflows)) {
    const file = wf.files?.length ? [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: wf.id } }] : [];
    runbooks[wf.id] = { id: wf.id, steps: [...file, ...wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r }))] };
  }
  const layout = layoutOf(withLanes(cfg.lanes), cfg.slots ?? DEFAULTS.slots, cfg.pools ?? [], cfg.laneOrder);
  return {
    ...cfg, text, base, runbooks, workflows, streamLists,
    db: join(base, cfg.db ?? 'state/work.db'),
    snapshotCopyTo: cfg.snapshots?.copyTo ? resolve(base, cfg.snapshots.copyTo) : null,
    slots: layout.total, machineSlots: layout.cap, lanes: layout.lanes, pools: layout.pools, laneKey: layout.key,
    sideJobs: cfg.sideJobs ?? DEFAULTS.sideJobs,
    port: portOf(cfg),
    web: cfg.web ? resolve(base, cfg.web) : installedWeb(),
    paused: cfg.paused === true,
    adapters: resolveAdapterPaths(cfg.adapters, base),
    companions: cfg.companions ?? {},
    filing: cfg.filing ?? {},
    spillproof: cfg.spillproof ?? {},
    cards: cfg.cards ?? {},
    chatPlant: cfg.chatPlant ?? {}, chat: cfg.chat ?? {},
    update: cfg.update ?? {}, learn: cfg.learn ?? {}, strays: cfg.strays ?? {},
    cors: cfg.cors ?? [], proxy: cfg.proxy ?? {}, webhooks: cfg.webhooks ?? {}, limiter: cfg.limiter ?? {},
    screen: cfg.screen?.wordsFile ? { ...cfg.screen, wordsFile: resolve(base, cfg.screen.wordsFile), wordsSources: (cfg.screen.wordsSources ?? []).map(s => resolve(base, s)) } : cfg.screen ?? {},
    policy: resolvePolicy(cfg.limits),
    apiLimits: apiLimits(cfg.api),
  };
}

// The validated config text, saved under its content hash beside the config file (so relative paths mean the same).
// A job loads this copy, never the live file: an edit that is half done, or one the engine has not accepted, cannot
// fail or change a job.
// The store a config file names, read with no check of the rest of the file: a read-only command (`questions check presses`) needs only the
// path, so a lane written in an older or newer shape never stops it. Returns null when the file holds no readable JSON.
export function storePathOf(file) {
  const path = resolve(file);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return join(dirname(path), typeof raw?.db === 'string' ? raw.db : 'state/work.db');
  } catch { return null; }
}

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

// A remoteSlots.repos key that names no repository of adapters.repos cannot be written (src/sheets.mjs). With a command that takes an
// address the list is not read, so what it holds is never a fault.
// A key the file already held is left to the alarm (src/sheets.mjs repoKeysAlarm): a save that changes nothing there is not refused for it.
export function refuseRepoKeys(raw, was = {}) {
  const far = raw.adapters?.agent?.remoteSlots, had = new Set(was.adapters?.agent?.remoteSlots?.repos ?? []);
  const bad = (takesAddress(far?.cmd) ? [] : far?.repos ?? []).filter(k => !had.has(k) && !(k in (raw.adapters?.repos ?? {})));
  if (bad.length) throw httpError(400, `remoteSlots.repos names no repository of adapters.repos: ${bad.join(', ')}`);
  const only = (far?.railwayOnly ?? []).filter(k => !(k in (raw.adapters?.repos ?? {})));
  if (only.length) throw httpError(400, `remoteSlots.railwayOnly names no repository of adapters.repos: ${only.join(', ')}`);
  const odd = Object.entries(raw.adapters?.repos ?? {}).flatMap(([k, r]) => (r?.needs ?? []).filter(n => !knownNeed(n) && !(was.adapters?.repos?.[k]?.needs ?? []).includes(n)).map(n => `${k}: ${n}`));
  if (odd.length) throw httpError(400, `adapters.repos needs a name that is not on the list of needs: ${odd.join(', ')}`);
}

export const COMPANIONS = ['agent', 'logins', 'cleanup', 'resources'];
export function settings(file) {
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  return { paused: raw.paused === true, cards: { npm: raw.cards?.npm !== false, commands: raw.cards?.commands === true, reviews: raw.cards?.reviews === true }, companions: Object.fromEntries(COMPANIONS.map(k => [k, raw.companions?.[k] ?? null])) };
}

// The npm setup card is on unless this engine's own config file turns it off; read from the file each time, so a change needs no restart.
export const npmCardOn = file => settings(file).cards.npm;

export function saveSettings(file, change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) throw httpError(400, 'body must be an object');
  const other = Object.keys(change).filter(k => !['paused', 'companions', 'cards'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  editConfig(file, raw => {
    const next = { ...raw, ...change, ...(change.companions && { companions: { ...raw.companions, ...change.companions } }), ...(change.cards && { cards: { ...raw.cards, ...change.cards } }) };
    refuseRepoKeys(next, raw);
    return next;
  });
  return settings(file);
}

// The one door for a config write: it reads the file now (never a copy read earlier), lets `change` edit it in place or return a
// replacement, refuses a result the schema does not accept (400, nothing written) and writes it atomically. `change` returning
// false writes nothing. `backup` names a copy of the old file to keep. Answers what was written, or false.
// An old file may still hold lane outcomes lists (handed on at load): they are left in the file, and the schema reads a copy without them.
const takeLists = raw => { const c = structuredClone(raw); takeStreamLists(c); return c; };
export function editConfig(file, change, { backup } = {}) {
  const path = resolve(file), old = readFileSync(path, 'utf8'), raw = JSON.parse(old);
  const out = change(raw);
  if (out === false) return false;
  const next = out ?? raw;
  try { assertValid('config', takeLists(next)); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
  if (backup) writeFileSync(backup, old);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  renameSync(tmp, path);
  return next;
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
  let lane;
  editConfig(file, raw => {
    raw.lanes = withLanes(raw.lanes); // the default workstream is written on its first change
    lane = [...raw.lanes, ...(raw.pools ?? [])].find(l => l.id === id);
    if (!lane) throw new Error(`no lane or pool ${id}`);
    lane.mode = mode;
  });
  return lane;
}

// POST /api/lanes/:id { slots }: one lane's or pool's slots. The config reload brings it to the scheduler with no restart.
export function setLaneSlots(file, id, slots) {
  if (!Number.isInteger(slots) || slots < 0 || slots > 1000) throw httpError(400, 'slots must be a whole number, 0 to 1000');
  const raw = editConfig(file, raw => {
    raw.lanes = withLanes(raw.lanes); // the default workstream is written on its first change
    const lane = [...raw.lanes, ...(raw.pools ?? [])].find(l => l.id === id);
    if (!lane) throw httpError(404, `no lane or pool ${id}`);
    lane.slots = slots;
  });
  return layoutOf(raw.lanes, raw.slots ?? DEFAULTS.slots, raw.pools ?? [], raw.laneOrder);
}

// POST /api/lanes/:id { name }: the name people read for a work stream. It writes that field alone; the id stays. An empty name
// clears it, so the name made from the id comes back. A refused name writes nothing.
export function setLaneName(file, id, name) {
  if (typeof name !== 'string') throw httpError(400, 'name must be text');
  const clean = name.trim();
  editConfig(file, raw => {
    raw.lanes = withLanes(raw.lanes);
    const lane = raw.lanes.find(l => l.id === id);
    if (!lane) throw httpError(404, `no work stream ${id}`);
    const faults = nameFaults(raw.lanes, id, clean);
    if (faults.length) throw httpError(400, faults.join('; '), { details: faults });
    if (clean) lane.name = clean; else delete lane.name;
  });
  return clean || null;
}

// PUT /api/config/models { build, review, check, judge, plan, interpret, default }: the model of each kind of job
// (adapters.agent.models; `default` is adapters.agent.model). Only the named ones change; null takes one out. A refused body
// writes nothing. Answers the models as written.
export const modelsOf = agent => ({ ...(agent?.model && { default: agent.model }), ...agent?.models });
export function setModelChoices(file, body) {
  // The body's shape (known jobs, a model name or null, at least one) is the spec's: the router checks it before this runs.
  return editConfig(file, raw => {
    const agent = raw.adapters?.agent;
    if (!agent) throw httpError(409, 'the config names no agent (adapters.agent)');
    const models = { ...agent.models };
    for (const [job, model] of Object.entries(body)) {
      if (job === 'default') { if (model === null) delete agent.model; else agent.model = model; }
      else if (model === null) delete models[job]; else models[job] = model;
    }
    if (Object.keys(models).length) agent.models = models; else delete agent.models;
  }).adapters.agent;
}

// PUT /api/lanes/order { ids }: the order the app lists the work streams in and the order they start work in, every lane id once.
// Only laneOrder is written, so every field of every lane stays, lanes by label too.
export function saveLaneOrder(file, body) {
  const ids = body?.ids;
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw httpError(400, 'ids must be a list of lane ids');
  editConfig(file, raw => {
    const known = withLanes(raw.lanes).map(l => l.id);
    const problems = [
      ...ids.filter((id, i) => ids.indexOf(id) !== i).map(id => `lane ${id} is named twice`),
      ...ids.filter(id => !known.includes(id)).map(id => `no lane ${id}`),
      ...known.filter(id => !ids.includes(id)).map(id => `lane ${id} is missing`),
    ];
    if (problems.length) throw httpError(400, problems.join('; '), { details: problems });
    raw.laneOrder = ids;
  });
  return ids;
}

export function saveLanes(file, body) {
  if (!KEYS.includes(body?.key)) throw httpError(400, `key must be one of ${KEYS.join(', ')}`);
  if (!Array.isArray(body.lanes)) throw httpError(400, 'lanes must be a list');
  const raw = editConfig(file, raw => {
    const old = Object.fromEntries([...(raw.lanes ?? []), ...(raw.pools ?? [])].map(x => [x.id, x]));
    // A lane by label (no key) cannot be written as a row: the editor would give it a key, and drop its rank, min and jobs.
    for (const l of raw.lanes ?? []) if (byLabel(l)) throw httpError(400, `lane ${l.id} is a lane by label: edit the config file, this editor would drop its rank, min and jobs`);
    const keep = id => Object.fromEntries(['description', 'abilities', 'mode', 'name'].filter(k => old[id]?.[k] !== undefined).map(k => [k, old[id][k]]));
    const other = body.lanes.find(l => l?.key !== undefined && l.key !== body.key);
    if (other) throw httpError(400, `lanes mix key kinds: ${body.key} and ${other.key}; use one kind per install`);
    raw.lanes = body.lanes.map(l => ({ id: l?.id, ...(l?.catchAll ? { catchAll: true } : { key: body.key, values: l?.values }), slots: l?.slots, ...keep(l?.id) }));
    raw.pools = (body.pools ?? []).map(p => ({ id: p?.id, jobs: p?.jobs, slots: p?.slots, ...keep(p?.id) }));
    delete raw.slots; // the machine total is the sum of the slots
    try { assertValid('config', raw); } catch (e) { throw httpError(400, e.message, { details: e.errors }); }
    const problems = checkLanes(raw.lanes, raw.pools);
    if (problems.length) throw httpError(400, problems.join('; '), { details: problems });
  });
  return layoutOf(raw.lanes, 0, raw.pools, raw.laneOrder);
}

// PUT /api/statuses: the tracker's status overrides (adapters.tracker.states) replaced by the body, which holds only what
// differs from the adapter's defaults. `in`: a status name to a meaning; `out`: a write to a status name, or null for none.
export function saveStates(file, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');
  const other = Object.keys(body).filter(k => !['in', 'out'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  const badOut = Object.entries(body.out ?? {}).filter(([k, v]) => !WRITE_STAGES.includes(k) || !(v === null || (typeof v === 'string' && v.trim())));
  if (badOut.length) throw httpError(400, `out takes ${WRITE_STAGES.join(', ')}, each a status name or null: ${badOut.map(([k]) => k).join(', ')}`);
  const states = Object.fromEntries(['in', 'out'].filter(k => Object.keys(body[k] ?? {}).length).map(k => [k, body[k]]));
  editConfig(file, raw => {
    const t = raw.adapters?.tracker;
    if (!t || t.kind === 'local') throw httpError(409, 'the config names no outside tracker');
    if (Object.keys(states).length) t.states = states; else delete t.states;
  });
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
  // `limiter.enabled` is live added or removed too, so a section that holds only it is no change.
  const noSwitch = c => { const { enabled, off, ...rest } = c?.limiter ?? {}; return { ...c, limiter: Object.keys(rest).length ? rest : undefined }; };
  before = noSwitch(raw(before)); after = noSwitch(raw(after));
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
const BOOT_FIELDS = ['adapters', 'webhooks', 'limiter', 'cors', 'proxy', 'classes', 'policy', 'apiLimits', 'minFreeGb', 'port', 'db', 'web'];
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
