// A board may require a design method (config `designMethod`): the steps a look must show, for the full path and the short path,
// and extra steps for one kind of work (site, app, mark, other), which count on the full path only. The engine, not the agent, sets
// the kind and the path; a step reports { name, ok, file } in the `design.method` part of a RESULT line. With no setting, nothing
// here acts. Pure, except `filesCheck` (it reads sizes through the function it is given).
import { reEscape } from './text.mjs';
export const KINDS = ['site', 'app', 'mark', 'other'];
export const PATHS = ['full', 'short'];

const names = v => (Array.isArray(v) ? v.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim()) : []);
// The normal form of the setting, or null when the board sets none.
export function methodOf(cfg) {
  const m = cfg?.designMethod;
  if (!m || typeof m !== 'object') return null;
  const extra = Object.fromEntries(KINDS.map(k => [k, names(m.extra?.[k])]));
  const kinds = Object.fromEntries(KINDS.filter(k => m.kinds?.[k]).map(k => [k, { words: names(m.kinds[k].words), paths: names(m.kinds[k].paths) }]));
  return { version: String(m.version ?? '1'), full: names(m.full), short: names(m.short), extra, kinds };
}

// The kind of work, set from the ticket's text and the changed paths by the board's setting: the first kind whose words match the
// text or whose path prefixes match a file, in the order site, app, mark; else other.
export function kindOf(method, { text = '', files = [] } = {}) {
  for (const k of ['site', 'app', 'mark']) {
    const r = method?.kinds?.[k];
    if (!r) continue;
    if (r.words.some(w => new RegExp(`\\b${reEscape(w)}\\b`, 'i').test(text))) return k;
    if (r.paths.some(p => files.some(f => String(f).startsWith(p)))) return k;
  }
  return 'other';
}
// Short only for a change to an existing page that adds no page, screen or new look. `added`: the new files that draw or show.
// `known`: whether the changed files are known at all: a look drawn with no branch is a new look, so full.
export const pathOf = ({ files = [], added = [], known = false } = {}) => (known && files.length && !added.length ? 'short' : 'full');

// What the steps reported, over all outputs: version, kind, path and each step by name (the last report of a step wins).
export function reportOf(outputs = {}) {
  const out = { steps: new Map() };
  for (const o of Object.values(outputs ?? {})) {
    const m = o?.design?.method;
    if (!m || typeof m !== 'object') continue;
    if (m.version != null) out.version = String(m.version);
    if (m.kind != null) out.kind = String(m.kind);
    if (m.path != null) out.path = String(m.path);
    for (const s of Array.isArray(m.steps) ? m.steps : []) if (s && typeof s.name === 'string') out.steps.set(s.name, s);
  }
  return out;
}

export const requiredSteps = (method, kind, path) => (path === 'short' ? method.short : [...method.full, ...(method.extra[kind] ?? [])]);

// The faults that keep a look from the owner: [] when each required step shows a file that exists and is not empty. `fileOk(file)`
// says whether it does. Each fault names the step.
export function methodFaults(method, outputs, { kind, path }, fileOk = () => true) {
  if (!method) return [];
  const rep = reportOf(outputs), out = [];
  if (!KINDS.includes(rep.kind)) out.push(`the design steps report the kind "${rep.kind ?? 'none'}", which is not one of ${KINDS.join(', ')}`);
  else if (rep.kind !== kind) out.push(`the design steps report the kind "${rep.kind}" but the engine sets "${kind}" for this work`);
  if (!PATHS.includes(rep.path)) out.push(`the design steps report the path "${rep.path ?? 'none'}", which is not full or short`);
  else if (rep.path !== path) out.push(`the design steps report the ${rep.path} path but the engine sets the ${path} path for this work`);
  if (rep.version !== method.version) out.push(`the design steps report the method version "${rep.version ?? 'none'}" but the board requires "${method.version}"`);
  for (const n of requiredSteps(method, kind, path)) {
    const s = rep.steps.get(n);
    if (!s) out.push(`the required step "${n}" is missing`);
    else if (s.ok !== true) out.push(`the required step "${n}" failed`);
    else if (typeof s.file !== 'string' || !s.file.trim() || !fileOk(s.file)) out.push(`the required step "${n}" shows no file that exists and is not empty`);
  }
  return out;
}

// The body of the `design-run` entry. `complete`: every step of the full path for this kind is held and ok.
export function runBody(method, outputs, { kind, path }, machine = 'engine') {
  const rep = reportOf(outputs), full = requiredSteps(method, kind, 'full');
  const ok = n => rep.steps.get(n)?.ok === true;
  return { complete: path === 'full' && full.every(ok), version: method.version, kind, path,
    steps: [...rep.steps.values()].map(s => ({ name: s.name, ok: s.ok === true, file: typeof s.file === 'string' ? s.file : '' })), machine };
}

export const ASK_METHOD = (faults, q = '') => `The engine did not show the owner your look${q ? ` (${String(q).slice(0, 300)})` : ''}: ${faults.join('; ')}. `
  + 'The board requires its design method. Run the missing step, report it in design.method with its file, then ask again.';

// `fileOk` for a folder: the file is inside it, exists and is not empty.
import { statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
export const filesCheck = dir => file => {
  try { const root = resolve(dir ?? '.'), p = resolve(root, file); return (p === root || p.startsWith(root + sep)) && statSync(p).isFile() && statSync(p).size > 0; } catch { return false; }
};
