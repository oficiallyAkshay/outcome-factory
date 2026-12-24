// The one list of needs that steps and machines share. A need is one thing a step requires of a machine; a sheet is what one
// machine says it has. Pure code: no board access, nothing stored. The engine builds the needs again at each ask (needsOf), so
// they are never a setting and never typed by an agent. Nothing calls this yet except the runbook check (src/workflows.mjs).
import { macSeen, signedInSeen, engineSeen } from './seen-build.mjs';
import { SIDE_JOBS } from './burst.mjs';

// The fixed kinds, in the order meets() tests them. No other kind exists.
export const KINDS = ['repo', 'os', 'browser', 'board', 'minutes', 'rewrite', 'vault', 'work'];
export const SHEET_FIELDS = ['os', 'repos', 'minutes', 'browser', 'board', 'rewrite', 'vault', 'build'];
const FLAGS = ['browser', 'board', 'rewrite', 'vault'];

// facts: { repo, repoKeys, job, text, macSendBack, longestMs, rewriteDue, vaultLacks, workOn }
//   repo: the ticket's repository key or null; repoKeys: the keys of adapters.repos; job: the run's job; text: the ticket text;
//   macSendBack: a waiting `seen-mac` send-back; longestMs: the longest time limit of the agent steps left (0 for none);
//   rewriteDue: a rewrite instruction not yet taken; vaultLacks: the next agent step names an item the repository's grant lacks;
//   workOn: the machine that alone holds work of this run (the `left:<run>` row or a failed push), or null.
export function needsOf(facts = {}) {
  const { repo = null, repoKeys = [], job = null, text = '', macSendBack = false, longestMs = 0, rewriteDue = false, vaultLacks = false, workOn = null } = facts;
  if (repo != null && !repoKeys.includes(repo)) throw new Error(`unknown repository key: ${repo}`);
  const needs = { repo: repo ?? 'none' };
  if ((job !== 'review' && macSeen(text)) || macSendBack) needs.os = 'mac';
  if (signedInSeen(text)) needs.browser = true;
  if (engineSeen(text) || SIDE_JOBS.has(job)) needs.board = true;
  if (Number(longestMs) > 0) needs.minutes = Math.ceil(Number(longestMs) / 60_000);
  if (rewriteDue) needs.rewrite = true;
  if (vaultLacks) needs.vault = true;
  if (workOn) needs.work = String(workOn);
  return needs;
}

const bad = (field, why) => { throw new Error(`sheet field "${field}" ${why}`); };

// Refuses the whole sheet and names the field: an unknown field, a missing field, an empty `repos` or a value that names nothing real.
export function checkSheet(sheet, { repos = [] } = {}) {
  if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) throw new Error('sheet is not an object');
  for (const k of Object.keys(sheet)) if (!SHEET_FIELDS.includes(k)) bad(k, 'is not a known field');
  for (const k of SHEET_FIELDS) if (!(k in sheet)) bad(k, 'is missing');
  if (!['mac', 'linux'].includes(sheet.os)) bad('os', 'is not mac or linux');
  if (!Array.isArray(sheet.repos) || !sheet.repos.length) bad('repos', 'is empty');
  for (const r of sheet.repos) if (!repos.includes(r)) bad('repos', `names a repository that does not exist: ${r}`);
  if (sheet.minutes !== null && !(Number.isInteger(sheet.minutes) && sheet.minutes > 0)) bad('minutes', 'is not null or a whole number above 0');
  for (const k of FLAGS) if (typeof sheet[k] !== 'boolean') bad(k, 'is not true or false');
  if (typeof sheet.build !== 'string' || !sheet.build.trim()) bad('build', 'is empty');
  return sheet;
}

// Why one need is not met, or null. An unknown kind or repository key throws.
function lack(machine, sheet, kind, value, repos) {
  switch (kind) {
    case 'repo':
      if (typeof value !== 'string' || !value) throw new Error(`unknown repository key: ${value}`);
      if (value === 'none') return null;
      if (repos && !repos.includes(value)) throw new Error(`unknown repository key: ${value}`);
      return sheet.repos.includes(value) ? null : `${machine} does not hold the repository ${value}`;
    case 'os': return sheet.os === value ? null : `${machine} is not a ${value}`;
    case 'browser': return sheet.browser ? null : `${machine} has no signed-in browser`;
    case 'board': return sheet.board ? null : `${machine} cannot read the board`;
    case 'minutes': return sheet.minutes === null || sheet.minutes >= value ? null : `${machine} stops a step after ${sheet.minutes} minutes, the run needs ${value}`;
    case 'rewrite': return sheet.rewrite ? null : `${machine} cannot rewrite a branch`;
    case 'vault': return sheet.vault ? null : `${machine} cannot read the vault items of the step`;
    case 'work': return machine === value ? null : `the work of this run is only on ${value}`;
    default: throw new Error(`unknown need kind: ${kind}`);
  }
}

// { ok: true }, or { ok: false, need, reason } for the first need not met, in the order of KINDS.
export function meets(machine, sheet, needs, { repos } = {}) {
  for (const k of Object.keys(needs ?? {})) if (!KINDS.includes(k)) throw new Error(`unknown need kind: ${k}`);
  for (const kind of KINDS) {
    if (!(kind in needs)) continue;
    const reason = lack(machine, sheet, kind, needs[kind], repos);
    if (reason) return { ok: false, need: kind, reason };
  }
  return { ok: true };
}

// The needs that no sheet of the set ({ machine: sheet }) meets together. [] when one sheet meets them all. A need that no sheet meets
// alone is named; when each is met by some sheet but never by one sheet, every need of the set is named.
export function unmeetable(needs, sheets, opts = {}) {
  const set = Object.entries(sheets ?? {});
  if (set.some(([m, s]) => meets(m, s, needs, opts).ok)) return [];
  const kinds = KINDS.filter(k => k in needs);
  const alone = kinds.filter(k => !set.some(([m, s]) => meets(m, s, { [k]: needs[k] }, opts).ok));
  return alone.length ? alone : kinds;
}
