// Load an install's config: settings, lanes, and the runbook slots (runbooks/*.json from the config repository).
// The engine ships no runbooks of its own.
import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { assertValid, SCHEMAS } from './schema.mjs';
import { layoutOf } from './lanes.mjs';
import { resolvePolicy } from './policy.mjs';

// The app's pages: an app-managed engine (OF_ENGINE_HOME) serves the page build the app installs beside it.
const installedWeb = () => process.env.OF_ENGINE_HOME ? join(dirname(resolve(process.env.OF_ENGINE_HOME)), 'web', 'current') : null;

// Defaults live once, in the config schema; every reader takes them from here.
export const DEFAULTS = Object.fromEntries(['port', 'slots'].map(k => [k, SCHEMAS.config.properties[k].default]));

// The port the engine listens on: OF_PORT (set by `serve --port` too, so job processes see it) over the file over the default.
const portOf = cfg => Number(process.env.OF_PORT || cfg.port || DEFAULTS.port);

export function loadConfig(file) {
  const path = resolve(file);
  const base = dirname(path);
  const cfg = assertValid('config', JSON.parse(readFileSync(path, 'utf8')));
  const runbooks = {};
  const dir = join(base, cfg.runbooks ?? 'runbooks');
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const rb = assertValid('runbook', JSON.parse(readFileSync(join(dir, f), 'utf8')));
    // An agent step's index file lives in the config folder; the agent runs elsewhere (a worktree), so the path is made absolute.
    for (const s of rb.steps) if (s.kind === 'agent' && s.index && !isAbsolute(s.index)) s.index = resolve(base, s.index);
    runbooks[rb.id] = rb;
  }
  const workflows = {};
  const wdir = join(base, cfg.workflows ?? 'workflows');
  if (existsSync(wdir)) for (const f of readdirSync(wdir).filter(f => f.endsWith('.json'))) {
    const wf = assertValid('workflow', JSON.parse(readFileSync(join(wdir, f), 'utf8')));
    workflows[wf.id] = wf;
    // A workflow is a runbook made of other runbooks, so the runner treats it as one.
    // A workflow that files tickets files them first, in a durable step of its own.
    const file = wf.files?.length ? [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: wf.id } }] : [];
    runbooks[wf.id] ??= { id: wf.id, steps: [...file, ...wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r }))] };
  }
  // Lanes by jobs (min, max, rank) are migrated to rows and pools here; a value in two lanes or mixed key kinds refuse the file.
  const layout = layoutOf(cfg.lanes ?? [], cfg.slots ?? DEFAULTS.slots, cfg.pools ?? []);
  return { base, db: join(base, cfg.db ?? 'state/work.db'), slots: layout.total, lanes: layout.lanes, pools: layout.pools, laneKey: layout.key, port: portOf(cfg), web: cfg.web ? resolve(base, cfg.web) : installedWeb(), paused: cfg.paused === true, adapters: cfg.adapters ?? {}, companions: cfg.companions ?? {}, guard: cfg.guard, dotfiles: cfg.dotfiles, tools: cfg.tools, code: cfg.code, update: cfg.update ?? {}, learn: cfg.learn ?? {}, cors: cfg.cors ?? [], webhooks: cfg.webhooks ?? {}, cutover: { ...cfg.cutover, incumbent: cfg.cutover?.incumbent ? resolve(base, cfg.cutover.incumbent) : null }, screen: cfg.screen?.wordsFile ? { ...cfg.screen, wordsFile: resolve(base, cfg.screen.wordsFile) } : cfg.screen ?? {}, runbooks, workflows, policy: resolvePolicy(cfg.limits) };
}

// The settings the app's page reads and writes: paused, slots and the companions (the helper program chosen for each
// role; null when none is set).
export const COMPANIONS = ['agent', 'logins', 'cleanup', 'resources'];
export function settings(file) {
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  return { paused: raw.paused === true, slots: raw.slots ?? DEFAULTS.slots, companions: Object.fromEntries(COMPANIONS.map(k => [k, raw.companions?.[k] ?? null])) };
}

// Change paused, slots or companions in the config file: checked against the config schema first, then written whole
// through a rename, so the engine's reload never reads half a file. Any other key is refused (status 400).
export function saveSettings(file, change) {
  const bad = m => { throw Object.assign(new Error(m), { status: 400 }); };
  if (!change || typeof change !== 'object' || Array.isArray(change)) bad('body must be an object');
  const other = Object.keys(change).filter(k => !['paused', 'slots', 'companions'].includes(k));
  if (other.length) bad(`unknown key: ${other.join(', ')}`);
  const raw = JSON.parse(readFileSync(resolve(file), 'utf8'));
  const next = { ...raw, ...change, ...(change.companions && { companions: { ...raw.companions, ...change.companions } }) };
  try { assertValid('config', next); } catch (e) { bad(e.message); }
  writeConfig(file, next);
  return settings(file);
}

export function writeConfig(file, raw) {
  const tmp = `${resolve(file)}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, resolve(file));
}
