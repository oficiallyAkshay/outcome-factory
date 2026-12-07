// Lane modes, for moving work from another worker one lane at a time.
// live: the engine starts work. plan-only: it plans and records what it would start, and starts nothing. off: neither.
// A lane without a mode is live. Going back is one setting: of lane <id> <mode>.
import { readFileSync, writeFileSync, renameSync, watchFile, unwatchFile } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from './config.mjs';

export const MODES = ['live', 'plan-only', 'off'];
export const modeOf = l => l.mode ?? 'live';

// The plan-only decisions, oldest first: one plan entry per ticket and lane.
export function planDecisions(db) {
  return db.raw.prepare(`SELECT ticket, body, at FROM entries WHERE kind='plan' ORDER BY at, rowid`).all()
    .map(r => ({ ticket: r.ticket, at: r.at, ...JSON.parse(r.body) }));
}

// Set one lane's mode in the config file. The file is checked before it is written, and written whole.
export function setLaneMode(file, id, mode) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const lane = (raw.lanes ?? []).find(l => l.id === id);
  if (!lane) throw new Error(`no lane ${id}`);
  lane.mode = mode;
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, path);
  return lane;
}

// Watch the config file. On a change: load and check it, then hand it over. A bad file keeps the old config.
// The file is polled by its stat, so a file that an editor or setLaneMode replaces is still seen.
export function watchConfig(file, onChange, log = () => {}, { interval = 1000, debounce = 200 } = {}) {
  const path = resolve(file);
  let timer = null;
  const reload = () => {
    timer = null;
    try { onChange(loadConfig(path)); log(`config reloaded from ${path}`); }
    catch (e) { log(`config not reloaded, old config kept: ${e.message}`); }
  };
  const onStat = (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size && cur.ino === prev.ino) return;
    clearTimeout(timer);
    timer = setTimeout(reload, debounce);
  };
  watchFile(path, { interval, persistent: true }, onStat);
  return { close() { clearTimeout(timer); unwatchFile(path, onStat); } };
}
