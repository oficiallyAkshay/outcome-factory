// The slot counts, written through one function that keeps a change record. Three counts, one for each place that runs work:
// `production-mac` (adapters.agent.remoteSlots.slots), `railway` (adapters.agent.burst.cells) and `this-mac`. One table on the board
// (slot_counts), one row for each change: time, name, old value, new value, source. The old value of a row is the new value of the
// row before it; the newest row of a name is the count in force. No total and no share of one is stored: a machine count is its own
// number and no count limits another. The settings file shows the same numbers, but the engine reads the table: a hand edit of the
// file changes no count and raises one alarm that names the command to run.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { editConfig } from './config.mjs';
import { layoutOf, withLanes } from './lanes.mjs';
import { httpError } from './http-error.mjs';
import { RUN_VAR } from './run-var.mjs';
import { LIMIT } from './burst.mjs';
import { limitOf } from '../adapters/agent/cells.mjs';
import { HOSTS, farKey, cellsKey, homeKey, countOf } from '../adapters/hosts.mjs';
import { SCHEMAS } from './schema.mjs';

export const NAMES = ['production-mac', 'railway', 'this-mac'];
export const SOURCES = ['app or API', 'command', 'first start']; // and no other
export const EDIT_ALARM = 'slot-counts:file';
const OLD_ROWS = ['total', 'other-mac']; // the names of the rows an earlier version wrote: kept as the record, converted once, never read again
const LEGACY = Object.fromEntries(HOSTS.filter(h => h.limited).map(h => [h.count, h.key])); // the cells:limit: rows the first start folds in
const MAX = 1000;

// The count in force for a name, or null when the table has no row for it (or the database has no such table: a fake in a test).
export const inForce = (db, name) => db.slotCount?.(name) ?? null;
export const rowsOf = db => db.slotRows?.() ?? [];

// The values the settings file holds, for the names its blocks give. The file's `slots` key is the lane layout's own number: this
// Mac's count is what it leaves after the production Mac's.
export function fileCounts(raw) {
  const far = raw.adapters?.agent?.remoteSlots, burst = raw.adapters?.agent?.burst, lanes = withLanes(raw.lanes);
  const sum = layoutOf(lanes, raw.slots ?? SCHEMAS.config.properties.slots.default, raw.pools ?? []).total;
  return {
    'this-mac': Math.max(0, sum - (far?.slots ?? 0)),
    ...(far && { 'production-mac': far.slots }), ...(burst && { railway: burst.cells ?? 4 }),
  };
}

const readRaw = file => JSON.parse(readFileSync(resolve(file), 'utf8'));

// First start: each missing name is seeded from what is in force now (a board override wins over the settings file), then the
// cells:limit: rows go. The rows of the old total and share are converted once: this-mac is the old total less the old share, and
// production-mac is the old share. A second start seeds nothing; a start that stopped halfway seeds the missing names at the next one.
export function seedPlan(db, raw) {
  const file = fileCounts(raw), burst = raw.adapters?.agent?.burst, rows = [];
  const oldTotal = inForce(db, 'total'), oldShare = inForce(db, 'other-mac');
  for (const name of NAMES) {
    if (!(name in file) && !(name === 'production-mac' && oldShare !== null) && !(name === 'this-mac')) continue;
    if (inForce(db, name) !== null) continue;
    const legacy = LEGACY[name] ? db.kv(`${LIMIT}${LEGACY[name]}`) : null;
    let v;
    if (name === 'this-mac' && oldTotal !== null) v = Math.max(0, oldTotal - (oldShare ?? 0));
    else if (name === 'production-mac' && oldShare !== null) v = oldShare;
    else v = legacy === null ? file[name] : Number(legacy);
    if (name === 'railway' && v > (burst.maxCells ?? 4)) v = burst.maxCells ?? 4;
    rows.push({ name, old: null, value: v, source: 'first start' });
  }
  return { rows, file };
}
export function seedCounts(db, raw, { log = () => {}, plan = seedPlan(db, raw) } = {}) {
  for (const r of plan.rows) { db.slotAdd(r); log(`slot counts: ${r.name} seeded as ${r.value} at the first start`); }
  if (NAMES.every(n => !(n in plan.file) || inForce(db, n) !== null)) for (const k of db.kvKeys?.(LIMIT) ?? []) db.kvDelete(k);
  return plan.rows.map(r => r.name);
}

// The engine's view of a loaded config: the counts come from the table. A file that holds another number is a hand edit: the count
// stays, one alarm names both numbers and the command, and nothing is recorded.
export function applyCounts(cfg, db, { log = () => {} } = {}) {
  let raw; try { raw = JSON.parse(cfg.text); } catch { return cfg; }
  seedCounts(db, raw, { log });
  const file = fileCounts(raw), edits = [];
  const out = { ...cfg };
  for (const name of NAMES) {
    const v = inForce(db, name);
    if (v === null || !(name in file)) continue;
    if (v !== file[name]) edits.push(`${name}: the file holds ${file[name]}, the count in force is ${v}; run: outcome-factory slots set ${name} ${file[name]} to take the file's number, or set the file back to ${v}`);
  }
  if (edits.length) { if (!db.alarmed(EDIT_ALARM).count) db.alarm({ key: EDIT_ALARM, text: `a hand edit of a slot count in the settings file does not apply (${edits.join('; ')})` }); }
  else db.clearAlarm?.(EDIT_ALARM);
  const here = inForce(db, 'this-mac'), far = cfg.adapters?.agent?.remoteSlots, mac = inForce(db, 'production-mac');
  if (here !== null) {
    const sum = here + (far ? mac ?? far.slots : 0);
    if (sum !== cfg.slots) {
      const L = layoutOf(cfg.lanes, sum, cfg.pools);
      Object.assign(out, { slots: L.total, machineSlots: L.cap, lanes: L.lanes, pools: L.pools });
    }
  }
  if (far && mac !== null && mac !== far.slots) out.adapters = { ...cfg.adapters, agent: { ...cfg.adapters.agent, remoteSlots: { ...far, slots: mac } } };
  return out;
}

// The one writer. `changes` is { 'production-mac'?, railway?, 'this-mac'? }; a count in it changes and no other does; null goes back
// to the value in the settings file. All values are checked together; a refused write changes nothing. A change of a count adds one
// row; a value already in force adds none. The settings file is written too, so it shows the same numbers. Answers the counts in force.
export function setCounts(db, file, changes, source, { log = () => {}, raw: given = null } = {}) {
  if (!SOURCES.includes(source) || source === 'first start') throw new Error(`source must be "app or API" or "command"`);
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw httpError(400, 'body must name at least one count');
  const raw = file ? readRaw(file) : structuredClone(given); // no settings file (an engine with none): the live settings stand in, and nothing is written
  const plan = seedPlan(db, raw), has = plan.file;
  const cur = Object.fromEntries(NAMES.filter(n => n in has).map(n => [n, inForce(db, n) ?? plan.rows.find(r => r.name === n).value]));
  const want = { ...cur };
  for (const [name, v] of Object.entries(changes)) {
    if (!NAMES.includes(name)) throw httpError(400, `unknown count: ${name}`);
    if (name === 'production-mac' && !('production-mac' in has)) throw httpError(409, 'the config names no remote slots (adapters.agent.remoteSlots with its cmd)');
    if (name === 'railway' && !('railway' in has)) throw httpError(409, 'there is no burst block');
    if (v === null) { want[name] = has[name]; continue; }
    if (!Number.isInteger(v)) throw httpError(400, `${name} must be a whole number`);
    want[name] = v;
  }
  for (const n of ['production-mac', 'this-mac']) if (want[n] != null && (want[n] < 0 || want[n] > MAX)) throw httpError(400, `${n} must be 0 to ${MAX}`);
  const max = raw.adapters?.agent?.burst?.maxCells ?? 4;
  if (want.railway != null && (want.railway < 0 || want.railway > max)) throw httpError(400, `railway must be 0 to ${max} (burst.maxCells)`);
  const far = raw.adapters?.agent?.remoteSlots, burst = raw.adapters?.agent?.burst;
  const sum = want['this-mac'] + (far ? want['production-mac'] : 0); // what the lane layout shares: derived, never stored as a count
  const layout = layoutOf(withLanes(raw.lanes), sum, raw.pools ?? []);
  raw.slots = sum;
  if (far) far.slots = want['production-mac'];
  if (burst && want.railway != null) burst.cells = want.railway;
  seedCounts(db, raw, { log, plan });
  for (const n of Object.keys(want)) if (want[n] !== cur[n]) { db.slotAdd({ name: n, old: cur[n], value: want[n], source }); log(`slot counts: ${n} ${cur[n]} -> ${want[n]} (${source})`); }
  if (file) editConfig(file, fresh => { // the file as it is now: only the counts change
    const f = fresh.adapters?.agent?.remoteSlots, b = fresh.adapters?.agent?.burst;
    fresh.slots = want['this-mac'] + (f ? want['production-mac'] ?? f.slots : 0);
    if (f) f.slots = want['production-mac'];
    if (b && want.railway != null) b.cells = want.railway;
  });
  db.clearAlarm?.(EDIT_ALARM);
  return { 'production-mac': far ? want['production-mac'] : 0, railway: want.railway ?? null, 'this-mac': want['this-mac'], layout, remoteSlots: far ?? null };
}

// PUT /api/config/slots { 'production-mac'?, railway?, 'this-mac'? }: each count named is set, the others stay as they are.
export function putSlots(db, file, body, source, log) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');
  const other = Object.keys(body).filter(k => !NAMES.includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  return setCounts(db, file, body, source, { log });
}

// The refusal of a write from a build session by the command: the run variable of a build session is set.
export const commandRefused = (env = process.env) => (env[RUN_VAR] ? 'a build session may not change slot counts: try it on a copy, a second engine with its own database, port and settings' : null);

// The counts the engine uses, as GET /api/config/slots gives them. They are the counts the settings hold, never a value a lane sum or a heat
// cut lowered: this Mac's count is the layout's cap (what the settings share) less the production Mac's, and each far count is read as the
// placing rule reads it. `layout` is the engine's lane layout; `remote` and `burst` are its settings blocks, or null.
export function usedCounts(db, layout, remote, burst) {
  const far = remote ? limitOf(db, farKey(), remote.slots) : 0;
  return { [countOf(homeKey())]: Math.max(0, layout.cap - far), ...(remote && { [countOf(farKey())]: far }), ...(burst && { [countOf(cellsKey())]: limitOf(db, cellsKey(), burst.cells) }) };
}

// `slots check --three-counts` (also `--counts`): the faults in the three counts: a count the engine uses that differs from its newest record, a
// count the engine uses with no record, a record after the first-start seed whose source is not `app or API` or `command`, a record
// whose old value differs from the new value of the record before, a record with a name that is none of the three, a record of
// the old total or share written after a record of a new name, and 1 when there is no record or the engine gives no counts.
// `used` is { 'production-mac', railway, 'this-mac' } from the engine, or null.
export function checkThreeCounts(db, used) {
  const rows = rowsOf(db);
  let n = rows.some(r => NAMES.includes(r.name)) && used ? 0 : 1;
  const last = {};
  let converted = false;
  for (const r of rows) {
    if (OLD_ROWS.includes(r.name)) { if (converted) n++; continue; }
    if (!NAMES.includes(r.name)) { n++; continue; }
    if (r.name !== 'railway') converted = true; // railway is a name of both schemes: only a production-mac or this-mac row starts the switch
    const first = !(r.name in last);
    if (!SOURCES.includes(r.source) || (!first && r.source === 'first start')) n++;
    if (!first && r.old !== last[r.name]) n++;
    last[r.name] = r.new;
  }
  if (used && converted) for (const [name, v] of Object.entries(used)) if (!NAMES.includes(name) || !(name in last) || v !== last[name]) n++;
  return n;
}
