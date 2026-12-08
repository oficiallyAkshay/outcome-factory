// The settings the page changes: pause, total slots and the chosen companion tool for each role.
// Each write goes into the config file, checked and written whole; the engine's config watcher applies it.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import * as nodeOs from 'node:os';
import { assertValid } from './schema.mjs';

export const ROLES = ['agent', 'logins', 'cleanup', 'resources'];
const bad = m => { throw Object.assign(new Error(m), { status: 400 }); };

// The settings as the page reads them.
// A loaded config gives slotsSetting (the file's slots); its slots is the lane total, which can differ.
export const settingsOf = raw => ({ paused: raw?.paused === true, slots: raw?.slotsSetting ?? raw?.slots ?? 2, companions: { ...(raw?.companions ?? {}) } });

// patch: { paused?, slots?, companions?: { role: toolId } }. Returns the new settings.
export function saveSettings(file, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) bad('body must be an object');
  const path = resolve(file);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (patch.paused !== undefined) { if (typeof patch.paused !== 'boolean') bad('paused must be true or false'); raw.paused = patch.paused; }
  if (patch.slots !== undefined) { if (!Number.isInteger(patch.slots) || patch.slots < 1 || patch.slots > 1000) bad('slots must be a whole number from 1 to 1000'); raw.slots = patch.slots; }
  if (patch.companions !== undefined) {
    if (!patch.companions || typeof patch.companions !== 'object') bad('companions must be an object');
    for (const [role, id] of Object.entries(patch.companions)) {
      if (!ROLES.includes(role)) bad(`role must be one of ${ROLES.join(', ')}`);
      if (id !== null && (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(id))) bad(`${role}: a tool id or null`);
      raw.companions ??= {};
      if (id === null) delete raw.companions[role]; else raw.companions[role] = id;
    }
  }
  assertValid('config', raw);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, path);
  return settingsOf(raw);
}

// This machine's size and load now.
export function host(os = nodeOs) {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return { cores, memory: os.totalmem(), load: Math.round(os.loadavg()[0] * 10) / 10 };
}

// Slots this machine can hold: one core and 2 GB of memory for each run, with 2 cores kept for the machine itself.
export const GB = 1024 ** 3;
export function recommendSlots({ cores, memory }) {
  const byCpu = Math.max(1, cores - 2), byMemory = Math.max(1, Math.floor(memory / (2 * GB)));
  return { slots: Math.min(byCpu, byMemory), limit: byCpu <= byMemory ? 'cores' : 'memory' };
}
