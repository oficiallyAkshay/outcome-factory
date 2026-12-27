// The slot counts, written through one function that keeps a change record. Three counts: `total` (the machine total, config key
// `slots`), `other-mac` (adapters.agent.remoteSlots.slots) and `railway` (adapters.agent.burst.cells). One table on the board
// (slot_counts), one row for each change: time, name, old value, new value, source. The old value of a row is the new value of the
// row before it; the newest row of a name is the count in force. The settings file shows the same numbers, but the engine reads
// the table: a hand edit of the file changes no count and raises one alarm that names the command to run.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SCHEMAS } from './schema.mjs';
import { editConfig } from './config.mjs';
import { layoutOf, withLanes } from './lanes.mjs';
import { httpError } from './http-error.mjs';
import { RUN_VAR } from './run-var.mjs';
import { LIMIT } from './burst.mjs';

export const NAMES = ['total', 'other-mac', 'railway'];
export const SOURCES = ['app or API', 'command', 'first start']; // and no other
export const EDIT_ALARM = 'slot-counts:file', SEED_ALARM = 'slot-counts:seed';
const LEGACY = { 'other-mac': 'remote', railway: 'burst' }; // the cells:limit: rows the first start folds in

// The count in force for a name, or null when the table has no row for it (or the database has no such table: a fake in a test).
export const inForce = (db, name) => db.slotCount?.(name) ?? null;
export const rowsOf = db => db.slotRows?.() ?? [];

// The values the settings file holds, for the names its blocks give.
export function fileCounts(raw) {
  const far = raw.adapters?.agent?.remoteSlots, burst = raw.adapters?.agent?.burst;
  return {
    total: layoutOf(withLanes(raw.lanes), raw.slots ?? SCHEMAS.config.properties.slots.default, raw.pools ?? []).total,
    ...(far && { 'other-mac': far.slots }), ...(burst && { railway: burst.cells ?? 4 }),
  };
}

const readRaw = file => JSON.parse(readFileSync(resolve(file), 'utf8'));

// First start: each missing name is seeded from what is in force now (a board override wins over the settings file), then the
// cells:limit: rows go. A second start seeds nothing; a start that stopped halfway seeds the missing names at the next one.
export function seedPlan(db, raw) {
  const file = fileCounts(raw), burst = raw.adapters?.agent?.burst, rows = [];
  let over = false;
  const at = name => inForce(db, name) ?? rows.find(r => r.name === name)?.value ?? null;
  for (const name of NAMES) {
    if (!(name in file) || inForce(db, name) !== null) continue;
    const legacy = LEGACY[name] ? db.kv(`${LIMIT}${LEGACY[name]}`) : null;
    let v = legacy === null ? file[name] : Number(legacy);
    const total = at('total') ?? file.total;
    if (name === 'other-mac' && v > total) { v = total; over = true; }
    if (name === 'railway' && v > (burst.maxCells ?? 4)) v = burst.maxCells ?? 4;
    rows.push({ name, old: null, value: v, source: 'first start' });
  }
  return { rows, over, file };
}
export function seedCounts(db, raw, { log = () => {}, plan = seedPlan(db, raw) } = {}) {
  for (const r of plan.rows) { db.slotAdd(r); log(`slot counts: ${r.name} seeded as ${r.value} at the first start`); }
  if (plan.over) db.alarm({ key: SEED_ALARM, text: `the other Mac count was over the machine total, so it was seeded as the total (${plan.rows.find(r => r.name === 'total')?.value ?? inForce(db, 'total')})` });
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
    if (v !== file[name]) edits.push(`${name}: the file holds ${file[name]}, the count in force is ${v}; run: outcome-factory slots set ${name} ${file[name] === v ? v : file[name]} to take the file's number, or set the file back to ${v}`);
  }
  if (edits.length) { if (!db.alarmed(EDIT_ALARM).count) db.alarm({ key: EDIT_ALARM, text: `a hand edit of a slot count in the settings file does not apply (${edits.join('; ')})` }); }
  else db.clearAlarm?.(EDIT_ALARM);
  const total = inForce(db, 'total');
  if (total !== null && total !== cfg.slots) {
    const L = layoutOf(cfg.lanes, total, cfg.pools);
    Object.assign(out, { slots: L.total, machineSlots: L.cap, lanes: L.lanes, pools: L.pools });
  }
  const far = cfg.adapters?.agent?.remoteSlots, mac = inForce(db, 'other-mac');
  if (far && mac !== null && mac !== far.slots) out.adapters = { ...cfg.adapters, agent: { ...cfg.adapters.agent, remoteSlots: { ...far, slots: mac } } };
  return out;
}

// The one writer. `changes` is { total?, 'other-mac'?, railway? }; null for other-mac or railway goes back to the value in the settings
// file. All values are checked together; a refused write changes nothing. A change of a count adds one row; a value already in force adds none.
// The settings file is written too, so it shows the same numbers. Answers the counts in force.
export function setCounts(db, file, changes, source, { log = () => {}, raw: given = null } = {}) {
  if (!SOURCES.includes(source) || source === 'first start') throw new Error(`source must be "app or API" or "command"`);
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw httpError(400, 'body must name at least one count');
  const raw = file ? readRaw(file) : structuredClone(given); // no settings file (an engine with none): the live settings stand in, and nothing is written
  const plan = seedPlan(db, raw), has = plan.file;
  const cur = Object.fromEntries(NAMES.filter(n => n in has).map(n => [n, inForce(db, n) ?? plan.rows.find(r => r.name === n).value]));
  const want = { ...cur };
  for (const [name, v] of Object.entries(changes)) {
    if (!NAMES.includes(name)) throw httpError(400, `unknown count: ${name}`);
    if (name === 'other-mac' && !('other-mac' in has)) throw httpError(409, 'the config names no remote slots (adapters.agent.remoteSlots with its cmd)');
    if (name === 'railway' && !('railway' in has)) throw httpError(409, 'there is no burst block');
    if (v === null && name !== 'total') { want[name] = has[name]; continue; }
    if (!Number.isInteger(v)) throw httpError(400, `${name} must be a whole number`);
    want[name] = v;
  }
  if (want.total < 1 || want.total > 1000) throw httpError(400, 'total must be 1 to 1000');
  if (want['other-mac'] != null && want['other-mac'] < 0) throw httpError(400, 'other-mac must be 0 or more');
  if (want['other-mac'] > want.total) throw httpError(400, 'other-mac must be at most total');
  const max = raw.adapters?.agent?.burst?.maxCells ?? 4;
  if (want.railway != null && (want.railway < 0 || want.railway > max)) throw httpError(400, `railway must be 0 to ${max} (burst.maxCells)`);
  // Lanes with slots of their own set the total by their sum; only lanes by label share the machine total this writes.
  const layout = layoutOf(withLanes(raw.lanes), want.total, raw.pools ?? []);
  if (layout.total !== want.total) throw httpError(409, `the lanes' own slots set the machine total to ${layout.total}: change them (POST /api/lanes/:id), or send total ${layout.total}`);
  raw.slots = want.total;
  const far = raw.adapters?.agent?.remoteSlots, burst = raw.adapters?.agent?.burst;
  if (far) far.slots = want['other-mac'];
  if (burst && want.railway != null) burst.cells = want.railway;
  seedCounts(db, raw, { log, plan });
  for (const n of Object.keys(want)) if (want[n] !== cur[n]) { db.slotAdd({ name: n, old: cur[n], value: want[n], source }); log(`slot counts: ${n} ${cur[n]} -> ${want[n]} (${source})`); }
  if (file) editConfig(file, fresh => { // the file as it is now: only the counts change
    fresh.slots = want.total;
    const f = fresh.adapters?.agent?.remoteSlots, b = fresh.adapters?.agent?.burst;
    if (f) f.slots = want['other-mac'];
    if (b && want.railway != null) b.cells = want.railway;
  });
  db.clearAlarm?.(EDIT_ALARM);
  return { total: want.total, 'other-mac': far ? want['other-mac'] : 0, railway: want.railway ?? null, layout, remoteSlots: far ?? null };
}

// PUT /api/config/slots { total, remote }: the machine total and the other Mac count, checked together and written in one write.
export function putSlots(db, file, body, source, log) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');
  const other = Object.keys(body).filter(k => !['total', 'remote'].includes(k));
  if (other.length) throw httpError(400, `unknown key: ${other.join(', ')}`);
  const { total, remote } = body;
  if (!Number.isInteger(total) || !Number.isInteger(remote)) throw httpError(400, 'total and remote must be whole numbers');
  if (total < 1 || total > 1000) throw httpError(400, 'total must be 1 to 1000');
  if (remote < 0) throw httpError(400, 'remote must be 0 or more');
  if (remote > total) throw httpError(400, 'remote must be at most total');
  const raw = readRaw(file);
  if (remote > 0 && !raw.adapters?.agent?.remoteSlots) throw httpError(409, 'the config names no remote slots (adapters.agent.remoteSlots with its cmd)');
  const r = setCounts(db, file, { total, ...(raw.adapters?.agent?.remoteSlots && { 'other-mac': remote }) }, source, { log });
  return { total: r.total, remote: r['other-mac'], local: r.total - r['other-mac'], layout: r.layout, remoteSlots: r.remoteSlots };
}

// The refusal of a write from a build session by the command: the run variable of a build session is set.
export const commandRefused = (env = process.env) => (env[RUN_VAR] ? 'a build session may not change slot counts: try it on a copy, a second engine with its own database, port and settings' : null);

// `slots check --counts`: counts the engine uses that differ from their newest record, plus records after the first-start seed whose
// source is not `app or API` or `command`, plus records whose old value differs from the new value of the record before, plus 1
// when there is no record or the engine gives no counts. `used` is { total, 'other-mac', railway } from the engine, or null.
export function checkCounts(db, used) {
  const rows = rowsOf(db);
  let n = rows.length && used ? 0 : 1;
  const last = {};
  for (const r of rows) {
    const first = !(r.name in last);
    if (!SOURCES.includes(r.source) || (!first && r.source === 'first start')) n++;
    if (!first && r.old !== last[r.name]) n++;
    last[r.name] = r.new;
  }
  if (used) for (const [name, v] of Object.entries(used)) if (name in last && v !== last[name]) n++;
  return n;
}
