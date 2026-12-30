// The proof of a Done-when line, its check-ins and its state: a leaf like after.mjs (no engine file is imported here), and pure.
// One writer stores it on the engine's line (src/proof-write.mjs); the proof scheduler (src/proof-schedule.mjs) reads its trigger, and
// the watcher (src/proof-watch.mjs) sets the line's state from proofState.
//   proof:    { target, window, trigger, source, readOn, measure?, watchOnly?, kind?, items? }
//   target:   'yes', or { comparison, number, unit }                    (UNITS)
//   window:   null (one check-in meets it), or { count, unit, reason } (minutes, hours or days)
//   trigger:  { type: 'clock', every, unit } | { type: 'clock', at: 'HH:MM', day? } | { type: 'event', event, line? }   (EVENTS)
//   source:   { type, ...its fields, select }                          (SOURCES; select: the selector code reads it by, src/proof-select.mjs)
//   measure:  optional plain words for what the target counts or what is true: a reader sees "Goal: 3 <measure>"
//   watchOnly: optional true: no work of ours can make the line true (another person's merge, a round that keeps it true), so the
//             line is watched and needs no session ticket (src/filing-check.mjs watchedLine)
//   kind:     optional: how a reader draws the number (KINDS); words for the reader like measure
//   items:    optional { path, name, ok, is?, url? }: where the named items are in the JSON text of the source (src/proof-select.mjs
//             selectItems); for the reader too
//   readOn:   'anywhere', or a machine from the engine's settings; a file or command source needs a machine
//   check-in: { value: true | false | <number>, made, items?, itemsCut? } | { skipped: <reason>, made } | { unread: <reason>, made }
//             | { unread: true, code: 'source-pending', notLanded: true, reason, made }: a wake read that found the data not landed yet
//   state:    locked, waiting or met                                   (STATES)
//   lock:     { locked, waitsFor, open }: waitsFor and open count the open build tickets under the line (lockOf), which hold its close;
//             locked is true only while they stop the proof from being read (locksReads); a proof holds no tickets
import { ticketOver } from './stage.mjs';
import { waitsOn, baseline, stalled } from './proof-panel.mjs';
import { clock } from './time.mjs';


export const SELECT_HELP = 'give "select", a selector code can run: number (a command that prints one number), field:<path> (a JSON field; field:<path>=<text> is 1 when it equals the text), count:<path> (the length of a JSON list) or match:<regex> (the number of lines that match)';
export const NO_SELECT = new Set(['judged-text']);

// The fault of a selector for a source type, or null when code can run it.
export function selectFault(type, select) {
  if (NO_SELECT.has(type)) return null;
  if (typeof select !== 'string' || select.trim() === '') return `missing: ${SELECT_HELP}`;
  const [, kind, arg] = /^(number|field|count|match)(?::([\s\S]*))?$/.exec(select) ?? [];
  if (!kind) return `"${select}" is not a selector code can run: ${SELECT_HELP}`;
  if (kind === 'number' && arg !== undefined) return '"number" takes no argument';
  if (kind === 'number' && type !== 'command') return 'number reads a command that prints one number; give field, count or match';
  if (kind !== 'number' && arg === undefined) return `"${kind}" needs its argument, as ${kind}:<${kind === 'match' ? 'regex' : 'path'}>`;
  if (kind === 'field' && !arg.split('=')[0].trim()) return 'field names no path';
  if (kind === 'match') { try { new RegExp(arg); } catch { return `"${arg}" is not a regular expression`; } if (!arg) return 'match gives no pattern'; }
  return null;
}

export const COMPARISONS = ['=', '!=', '<', '<=', '>', '>='];
export const UNITS = ['count', 'percent', 'seconds', 'minutes', 'hours', 'days', 'bytes', 'dollars'];
export const SPANS = ['minutes', 'hours', 'days'];
export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// The events the engine already hears. 'proof-met' chains proofs: it names the line whose proof it waits for.
export const EVENTS = ['ticket-done', 'pr-merged', 'ci-finished', 'release-published', 'run-ended', 'report-landed', 'proof-met'];
// Each source type with its own fields, all required text. `local` sources are read on a named machine. A github-query is scoped by
// one of `scope`: a repository (repo) or, for a user or organisation search, an owner with no repository (owner).
export const SOURCES = {
  'pull-request': { fields: ['repo', 'number'] , select: true },
  'ci-check': { fields: ['repo', 'workflow', 'branch'] , select: true },
  'github-query': { fields: ['query'], scope: ['repo', 'owner'] , select: true },
  'web-page': { fields: ['url', 'read'] , select: true },
  file: { fields: ['path', 'read'], local: true , select: true },
  command: { fields: ['command', 'read'], local: true , select: true },
  'board-query': { fields: ['query'] , select: true },
  metric: { fields: ['provider', 'name'] , select: true },
  'judged-text': { fields: ['text', 'question'], evidence: true },
};
// The evidence a judged-text proof reads: 1 to EVIDENCE_MAX typed sources, each with a selector, that code reads and
// fingerprints (src/proof-print.mjs), so an agent read starts only when the fingerprint changed. A file or command is read on the engine Mac only.
export const EVIDENCE_MAX = 5;
export const STATES = ['locked', 'waiting', 'met'];
const FIELDS = ['target', 'window', 'trigger', 'source', 'readOn'];
// measure, kind and items are for the reader: no count, lock or bar reads them, so they are not in FIELDS and a change of one is no edit.
export const MEASURE_MAX = 120;
export const KINDS = ['count', 'streak', 'list', 'before-after'];
const OPTIONAL = ['measure', 'watchOnly', 'kind', 'items'];
const ITEM_FIELDS = ['path', 'name', 'ok', 'is', 'url'];
const MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
const TEST = { '=': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim() !== '';
const posInt = v => Number.isInteger(v) && v > 0;
const list = a => a.join(', ');

// The Mac the engine runs on is always a named machine, under this fixed name, beside the machines of the config's filing.machines.
export const ENGINE_MACHINE = 'engine Mac';
// The machines a proof may be read on: the engine's own Mac first, then each machine of the settings (filing.machines) once.
export const withEngine = machines => [ENGINE_MACHINE, ...new Set((machines ?? []).filter(m => m && m !== ENGINE_MACHINE))];

// Each missing or wrong field of a proof, by name: [{ field, reason }], empty when it is valid. machines (the engine's settings):
// the machines a proof may be read on; with none given, any named machine is taken. repos (the keys of adapters.repos): with a list
// given, a GitHub source's bare repository name must be one of them (owner/name is always taken); with none, any name is taken.
export function proofFaults(proof, { machines, repos, select = false } = {}) {
  const out = [], bad = (field, reason) => out.push({ field, reason });
  if (!isObj(proof)) return [{ field: 'proof', reason: 'a proof is an object with target, window, trigger, source and readOn' }];
  for (const k of Object.keys(proof)) if (!FIELDS.includes(k) && !OPTIONAL.includes(k)) bad(k, `not a proof field: the fields are ${list(FIELDS)}, and an optional ${list(OPTIONAL)}`);
  if ('watchOnly' in proof && proof.watchOnly !== true) bad('watchOnly', 'true, or left out');
  if ('measure' in proof && !(text(proof.measure) && proof.measure.length <= MEASURE_MAX)) bad('measure', `not words of at most ${MEASURE_MAX} characters`);
  if ('kind' in proof && !KINDS.includes(proof.kind)) bad('kind', `"${proof.kind}" is not one of ${list(KINDS)}`);
  if ('items' in proof) itemSpec(proof.items, proof.source, bad);
  for (const k of FIELDS) if (!(k in proof)) bad(k, k === 'window' ? 'missing: give null for no window' : 'missing');
  if ('target' in proof) target(proof.target, bad);
  if (select && neverMissed(proof.target)) bad('target', 'always true: no reading can miss it, so it proves nothing; give the number that shows the line is done');
  if ('window' in proof) span(proof.window, bad);
  if ('trigger' in proof) trigger(proof.trigger, bad);
  if ('source' in proof && JSON.stringify(proof.source ?? null).includes('[redacted]')) bad('source', 'holds [redacted], text a job hid: write the address in full');
  const type = 'source' in proof ? source(proof.source, repos, bad, select) : null;
  if ('readOn' in proof) readOn(proof.readOn, type, machines, bad);
  if (type === 'judged-text' && (select || 'evidence' in proof.source)) evidence(proof.source.evidence, proof.readOn, repos, bad);
  return out;
}

// Where the items are in the source's text. Only JSON holds them: a number or match selector reads other text, and a judged-text
// source gives none.
function itemSpec(items, source, bad) {
  if (!isObj(items)) return bad('items', 'not { path, name, ok, is, url }');
  const select = source?.select ?? (source?.type === 'command' ? 'number' : '');
  if (source?.type === 'judged-text' || /^(number|match)(:|$)/.test(select)) bad('items', 'this source gives no JSON to name items from: print JSON and use field:<path> or count:<path>');
  for (const k of Object.keys(items)) if (!ITEM_FIELDS.includes(k)) bad(`items.${k}`, 'not an items field');
  if (typeof items.path !== 'string') bad('items.path', 'missing: the dotted path to the list, "" for the whole text');
  for (const k of ['name', 'ok']) if (!text(items[k])) bad(`items.${k}`, 'missing: the dotted path inside one item');
  for (const k of ['is', 'url']) if (k in items && !text(items[k])) bad(`items.${k}`, 'empty: give words, or leave it out');
}

// The evidence list of a judged-text source: each item a typed source code can read and fingerprint. A new or changed proof names it.
function evidence(items, on, repos, bad) {
  if (!Array.isArray(items) || !items.length) return bad('source.evidence', `missing: name the evidence the question reads, 1 to ${EVIDENCE_MAX} typed sources with a selector, that code reads and fingerprints (an old proof with none is read at most once a day)`);
  if (items.length > EVIDENCE_MAX) return bad('source.evidence', `at most ${EVIDENCE_MAX} sources`);
  items.forEach((e, i) => {
    const sub = [], add = (field, reason) => sub.push(`${field}: ${reason}`);
    if (!isObj(e) || !SOURCES[e.type]?.select) return bad(`source.evidence[${i}]`, 'code cannot fingerprint it: give a typed source (not judged-text) with its fields and a selector');
    source(e, repos, add, true);
    if (SOURCES[e.type].local && on !== ENGINE_MACHINE) sub.push(`a ${e.type} is fingerprinted on the ${ENGINE_MACHINE} only: give readOn "${ENGINE_MACHINE}"`);
    for (const m of sub) bad(`source.evidence[${i}]`, `code cannot fingerprint it: ${m}`);
  });
}

// A judged-text source is read by an agent, so its target is "yes": a number is read by code from a typed source (owner, 2026-12-23: no
// agent reads a line that code can read). The rule reads the proof's shape, never its words. One sentence, or null.
export function judgedTargetFault(proof) {
  if (proof?.source?.type !== 'judged-text' || proof.target === 'yes') return null;
  return `a judged-text source takes the target "yes"; a number target is read by code from a typed source: ${Object.keys(SOURCES).filter(t => t !== 'judged-text').join(', ')}`;
}

const NON_NEGATIVE = ['count', 'bytes', 'percent', 'seconds', 'minutes', 'hours', 'days', 'dollars'];
// Whether a number target is true for every value its unit can take: at least 0, or at most 100 percent.
export function alwaysTrue(t) {
  if (!t || typeof t !== 'object' || !NON_NEGATIVE.includes(t.unit) || !Number.isFinite(t.number)) return false;
  const { comparison: c, number: n } = t;
  if (c === '>=') return n <= 0;
  if (c === '>') return n < 0;
  if (c === '!=') return n < 0 || (t.unit === 'percent' && n > 100);
  if (c === '<=') return t.unit === 'percent' && n >= 100;
  if (c === '<') return t.unit === 'percent' && n > 100;
  return false;
}

// A target no reading can miss: a count, a share, a time, a size or a sum is never below 0.
const neverMissed = t => isObj(t) && ((t.comparison === '>=' && t.number <= 0) || (t.comparison === '>' && t.number < 0));

function target(t, bad) {
  if (t === 'yes') return;
  if (!isObj(t)) return bad('target', 'not "yes" or { comparison, number, unit }');
  for (const k of Object.keys(t)) if (!['comparison', 'number', 'unit'].includes(k)) bad(`target.${k}`, 'not a target field');
  if (!('comparison' in t)) bad('target.comparison', 'missing');
  else if (!COMPARISONS.includes(t.comparison)) bad('target.comparison', `"${t.comparison}" is not one of ${list(COMPARISONS)}`);
  if (!('number' in t)) bad('target.number', 'missing');
  else if (typeof t.number !== 'number' || !Number.isFinite(t.number)) bad('target.number', 'not a number');
  if (!('unit' in t)) bad('target.unit', 'missing');
  else if (!UNITS.includes(t.unit)) bad('target.unit', `"${t.unit}" is not one of ${list(UNITS)}`);
  else if (Number.isFinite(t.number)) {
    if (t.unit === 'percent' && (t.number < 0 || t.number > 100)) bad('target.number', 'a percent is from 0 to 100');
    if (['count', 'bytes'].includes(t.unit) && t.number < 0) bad('target.number', `a number of ${t.unit} is not below 0`);
  }
}

function span(w, bad) {
  if (w === null) return;
  if (!isObj(w)) return bad('window', 'not null or { count, unit, reason }');
  for (const k of Object.keys(w)) if (!['count', 'unit', 'reason'].includes(k)) bad(`window.${k}`, 'not a window field');
  if (!posInt(w.count)) bad('window.count', 'count' in w ? 'not a whole number above 0' : 'missing');
  if (!SPANS.includes(w.unit)) bad('window.unit', 'unit' in w ? `"${w.unit}" is not one of ${list(SPANS)}` : 'missing');
  if (!text(w.reason)) bad('window.reason', 'missing: a window always gives its reason');
}

function trigger(t, bad) {
  if (!isObj(t)) return bad('trigger', 'not { type: "clock", ... } or { type: "event", event }');
  const keys = Object.keys(t);
  if (t.type === 'clock') {
    if ('every' in t || 'unit' in t) {
      for (const k of keys) if (!['type', 'every', 'unit'].includes(k)) bad(`trigger.${k}`, 'not a field of an "every" clock');
      if (!posInt(t.every)) bad('trigger.every', 'every' in t ? 'not a whole number above 0' : 'missing');
      if (!SPANS.includes(t.unit)) bad('trigger.unit', 'unit' in t ? `"${t.unit}" is not one of ${list(SPANS)}` : 'missing');
      return;
    }
    for (const k of keys) if (!['type', 'at', 'day'].includes(k)) bad(`trigger.${k}`, 'not a clock field');
    if (!('at' in t)) bad('trigger.at', 'missing: give every and unit, or at (HH:MM) with an optional day');
    else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t.at ?? '')) bad('trigger.at', `"${t.at}" is not a time HH:MM`);
    if ('day' in t && !DAYS.includes(t.day)) bad('trigger.day', `"${t.day}" is not one of ${list(DAYS)}`);
    return;
  }
  if (t.type === 'event') {
    for (const k of keys) if (!['type', 'event', 'line'].includes(k)) bad(`trigger.${k}`, 'not an event field');
    if (!('event' in t)) bad('trigger.event', 'missing');
    else if (!EVENTS.includes(t.event)) bad('trigger.event', `"${t.event}" is not one of ${list(EVENTS)}`);
    if (t.event === 'proof-met' && !text(t.line)) bad('trigger.line', 'missing: name the line whose proof this one waits for');
    if (t.event !== 'proof-met' && 'line' in t) bad('trigger.line', 'only a proof-met event names a line');
    return;
  }
  bad('trigger.type', 'type' in t ? `"${t.type}" is not clock or event` : 'missing');
}

const REPO = /^[\w.-]+(\/[\w.-]+)?$/, OWNER = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
function source(s, repos, bad, needSelect) {
  if (!isObj(s)) { bad('source', `not { type, ... } with type one of ${list(Object.keys(SOURCES))}`); return null; }
  const spec = SOURCES[s.type];
  if (!spec) { bad('source.type', 'type' in s ? `"${s.type}" is not one of ${list(Object.keys(SOURCES))}` : 'missing'); return null; }
  const all = [...(spec.scope ?? []), ...spec.fields, ...(spec.select ? ['select'] : []), ...(spec.evidence ? ['evidence'] : [])];
  for (const k of Object.keys(s)) if (k !== 'type' && !all.includes(k)) bad(`source.${k}`, `not a field of a ${s.type} source: its fields are ${list(spec.scope ? [spec.scope.join(' or '), ...spec.fields] : spec.fields)}`);
  if (spec.scope) {
    const given = spec.scope.filter(k => k in s);
    if (!given.length) bad(`source.${spec.scope[0]}`, 'missing: give repo (a repository, owner/name) or owner (a user or organisation, for a search with no repository)');
    if (given.length > 1) bad(`source.${spec.scope[1]}`, 'give repo or owner, not both');
  }
  if (spec.select && (needSelect || 'select' in s)) { const why = selectFault(s.type, s.select); if (why) bad('source.select', why); }
  for (const k of all.filter(k => k !== 'select' && k !== 'evidence')) {
    const v = s[k];
    if (!(k in s)) { if (!spec.scope?.includes(k)) bad(`source.${k}`, 'missing'); }
    else if (k === 'number' ? !posInt(v) : !text(v)) bad(`source.${k}`, k === 'number' ? 'not a whole number above 0' : 'empty');
    else if (k === 'owner' && !OWNER.test(v)) bad('source.owner', `"${v}" is not a GitHub user or organisation name`);
    else if (k === 'repo' && !REPO.test(v)) bad('source.repo', `"${v}" is not a repository name or owner/name`);
    else if (k === 'repo' && !v.includes('/') && repos?.length && !repos.includes(v)) bad('source.repo', `"${v}" is not one of the engine's repositories (${list(repos)}): give owner/name, or owner for a user or organisation search`);
  }
  return s.type;
}

function readOn(r, type, machines, bad) {
  if (!text(r)) return bad('readOn', 'empty: give "anywhere" or a machine');
  const local = SOURCES[type]?.local;
  if (r === 'anywhere') { if (local) bad('readOn', `a ${type} source is read on a named machine, not anywhere`); return; }
  const known = (machines ?? []).filter(Boolean);
  if (known.length && !known.includes(r)) bad('readOn', `"${r}" is not a machine of the engine's settings: ${list(known)}`);
}

// A stored row as a check-in: { kind: 'value', value, made } | { kind: 'skipped' | 'unread', reason, made }, or null when it is
// neither. It reads the typed shape and the older sample rows of src/db.mjs ({ value, made, unread?, reason? }).
export function checkInOf(row) {
  if (!isObj(row) || !Number.isFinite(row.made)) return null;
  if ('skipped' in row) return { kind: 'skipped', reason: String(row.skipped ?? ''), made: row.made };
  if (typeof row.unread === 'string') return { kind: 'unread', reason: row.unread, made: row.made };
  if (row.unread === true) return { kind: 'unread', reason: String(row.reason ?? ''), made: row.made };
  const v = row.value;
  const named = Array.isArray(row.items) ? { items: row.items, ...(row.itemsCut > 0 ? { itemsCut: row.itemsCut } : {}) } : {};
  if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return { kind: 'value', value: v, made: row.made, ...named };
  return null;
}

// Whether one value meets the target: true for 'yes', a number that passes the comparison for the other. A value of the wrong
// type (a number for 'yes', a yes or no for a number) does not meet it.
export function meets(target, value) {
  if (target === 'yes') return value === true;
  return typeof value === 'number' && !!TEST[target?.comparison]?.(value, target.number);
}

export const windowMs = w => (w ? w.count * MS[w.unit] : 0);
// A check-in's value as its target reads it: a check-in of a "yes" proof stored as a number (1 for yes, 0 for no) is that yes or no.
export const valueOf = (target, v) => (target === 'yes' && typeof v === 'number' ? v >= 1 : v);

// The lock of line `line`'s proof from its outcome's child tickets: { locked, waitsFor (the count of open tickets under the line) }.
// Tickets are children of the line (a ticket's `line` is its number or a list of them), never of the proof. A build ticket runs a job
// that builds: not a gate, not a ticket with no job (a standing watcher that serves the line for as long as it watches), and not a
// job of NOT_BUILD (an outcome's review, a metrics watch, a report, a filing). It is open until its stage is done or stopped, or
// its intent closed or cancelled. `except`: ids that never lock (the proof's own repair tickets). A line with no open build ticket
// under it is unlocked; one filed under it later locks it again until it is done.
export const NOT_BUILD = ['review', 'report', 'filing'];
export function lockOf(children, line, except = new Set()) {
  const open = (children ?? []).filter(t => t && !except.has(t.id) && isBuild(t) && [t.line].flat().includes(line) && !ticketOver(t));
  return { locked: open.length > 0, waitsFor: open.length };
}
const isBuild = t => typeof t.job === 'string' && t.job !== '' && !NOT_BUILD.includes(t.job) && t.kind !== 'gate';
// The build tickets under line `line` that are done (merged), never stopped or cancelled ones: the fixes that landed under it.
export const fixesDone = (children, line) => (children ?? []).filter(t => t && isBuild(t) && [t.line].flat().includes(line)
  && (t.stage === 'done' || t.intent === 'closed') && t.intent !== 'cancelled' && t.stage !== 'stopped');

// Whether a proof's miss is red while build tickets are open under its line (src/proof-why.mjs afterFix): a Clock proof whose source costs
// no model (a command) or that runs at most once a day. Its miss after a fix under the line merged is red once for each merged fix.
export function redWhileOpen(proof) {
  const t = proof?.trigger;
  if (t?.type !== 'clock') return false;
  if (proof.source?.type === 'command') return true;
  return 'every' in t ? t.every * (MS[t.unit] ?? MS[`${t.unit}s`] ?? 0) >= MS.days : true;
}

// Whether an open build ticket under a line stops its proof from being READ: only a judged-text proof that runs
// more than once a day, because each of its reads pays for an agent. A clock of a day or slower, and every source code reads, are
// never locked. An open ticket never stops, hides or restarts a proof's count: it only holds the line open (src/proof-watch.mjs closeMet).
export function locksReads(proof) {
  if (proof?.source?.type !== 'judged-text') return false;
  const t = proof.trigger;
  if (t?.type !== 'clock') return true;
  return 'every' in t ? t.every * (MS[t.unit] ?? MS[`${t.unit}s`] ?? 0) < MS.days : false;
}

// When the count of line l restarted: its mark's time, and never before the last edit that gave its proof another source or machine. The
// edits outlive the mark, which a reworded line loses: a reading of the old source (a 0 that meant "no") must never count for the new
// one (a 0 that means "none left"). Null when nothing restarted it.
export function restartOf(l) {
  const at = [l.mark?.from, ...(l.edits ?? []).filter(e => e.changes?.some(c => c.field === 'source' || c.field === 'readOn')).map(e => e.at)].filter(Number.isFinite);
  return at.length ? Math.max(...at) : null;
}

// The check-ins of line l (its proof and mark) that count, of its stored ones (db.checkIns, each with `got`: when it was last read).
// One counts when what it shows was made after the count restarted (restartOf). A proof with no window asks whether the claim is true
// now, so a pass also counts when it was read after the count began (mark.since: the lock opened, or the line opened again), however
// old the fact it shows: a repository made private last week is still private. Such a pass must be of the proof's own source as it
// is now, and no miss may be newer than it, by what it shows or by when it was read: a yes from before a no never counts. Its run must
// have begun after the count did (`began`), and none counts on the pass where the lock opens, whose mark still holds the old count.
// A wake read that found the data not landed yet (src/proof-code-read.mjs readByCode): an unread check-in with the pending cause, its
// reason written by the engine with NOT_LANDED first. The store keeps a check-in's code and reason, not other fields, so the reason
// marks it; a `notLanded` field (a check-in not yet stored) marks it too.
export const NOT_LANDED = 'not landed yet: ';
export const notLanded = c => c?.notLanded === true || (c?.unread === true && c.code === 'source-pending' && String(c.reason ?? '').startsWith(NOT_LANDED));

// A not-landed check-in is skipped as if it were not made: a pull request had merged and its field was not in the source yet, so that
// read neither breaks nor starts an "N in a row" run.
export function countedOf(l, all) {
  const checkIns = all.filter(x => !notLanded(x)), from = restartOf(l), since = l.mark?.since ?? null;
  if (from == null) return checkIns;
  const isNow = !l.proof.window && since != null, source = isNow ? sourceText(l.proof) : null;
  const read = isNow ? checkIns.filter(x => !x.manual && x.source === source && checkInOf(x)?.kind === 'value') : [];
  const hit = x => meets(l.proof.target, valueOf(l.proof.target, x.value)), misses = read.filter(x => !hit(x));
  const fresh = new Set(read.filter(x => hit(x) && (x.began ?? x.got) > since && !misses.some(m => m.made >= x.made || m.got >= x.got)));
  return checkIns.filter(x => x.made > from || fresh.has(x));
}

// The proof's state from its check-ins and the time now. Pure. Option: locked (the build tickets under the line are not done).
// Returns { state, reason, at?, waitsOn? }: at is the check-in that met it, or that started the run that holds; waitsOn, on a waiting
// result, is first-check, target or window, so no caller reads the sentence.
//   No window: met by one value that meets the target.
//   A window: met when values that meet the target, with no miss between them, run from the first to one made a window later.
//     A value that misses breaks the run, and the next value that meets starts it again.
//   Skipped and unread check-ins never count for or against the target.
export function proofState(proof, checkIns, now, { locked = false } = {}) {
  if (locked) return { state: 'locked', reason: 'the build tickets under its line are not done' };
  const values = (checkIns ?? []).map(checkInOf).filter(c => c?.kind === 'value' && c.made <= now).sort((a, b) => a.made - b.made);
  const span = windowMs(proof.window);
  // The run that stands now is judged: a met proof can wait at the close gate for its build tickets, so a miss after
  // the run was long enough sets the count to 0.
  let start = null, done = null;
  for (const c of values) {
    if (!meets(proof.target, valueOf(proof.target, c.value))) { start = null; done = null; continue; }
    start ??= c;
    if (!done && c.made - start.made >= span) done = { state: 'met', at: start.made, reason: span ? `held from ${iso(start.made, now)} to ${iso(c.made, now)}` : `met by the check-in made ${iso(c.made, now)}` };
  }
  if (done) return done;
  if (span && start) return { state: 'waiting', at: start.made, reason: `held since ${iso(start.made, now)}, until ${iso(start.made + span, now)}`, waitsOn: 'window' };
  return values.length ? { state: 'waiting', reason: 'no check-in has met the target yet', waitsOn: 'target' } : { state: 'waiting', reason: 'no check-in yet', waitsOn: 'first-check' };
}

const iso = (ms, now) => clock(ms, { day: true, now });

// How a prompt asks an agent for a proof (the planner, the review): one text, so each writes what proofFaults reads. Its standard
// is that the cell counts what the goal names, cases are counted and not time, and a proof measures from its filing.
export const PROOF_ASK = 'Every line has a proof or a reason; a line with neither is refused. Ask three questions of each line, in this order. '
  + '(1) Does it need a proof? Could the claim still be false after its tickets merged and passed their tests and review? If not, it gets a reason and no proof: one short sentence that names what settles it (a test, the design review, a file the change adds, the owner\'s pick). '
  + 'A screen that matches its design, a feature its tests cover, a one-time move or clean-up, a release or a hand-over needs no proof. A line needs one when only live use can show it: real cases, a value in a live system, a thing a person must do, or a state that can come back or break later. '
  + '(2) What live thing can code count? Count real cases or things left, as they happen: messages sent, updates installed, old repositories still open. When nothing records the cases yet, a ticket of the line writes one record for each case, and the proof counts the records and reads 0 until then. '
  + '(3) Only when nothing can be counted, ask a yes or no question of a judged-text source once a day, {"type":"clock","every":1,"unit":"days"}, or on an event. A clock faster than a day holds a judged-text proof until its tickets are done. A time window comes last. '
  + 'The line\'s title is the proof in words: the claim plus its target, in at most 16 words, such as "Blocks nothing wrong on 100 real pushes"; the card adds only the count. A person new to the work understands it: no insider word, command, path or ticket id. An owner\'s pick or approval says so ("You approved the site"). '
  + 'The title covers what its tickets do: every ticket of the line moves its count, and one that cannot gets its own line. '
  + 'The lines of one outcome lead to one finish and stand in the order they happen, each with an After row for the lines it waits for. '
  + 'A proof is a JSON record, never text in a line: '
  + '{"target":"yes" or {"comparison":"=|!=|<|<=|>|>=","number":<n>,"unit":"<count|percent|seconds|minutes|hours|days|bytes|dollars>"},'
  + '"window":null,"trigger":{...},"source":{"type":"<type>",...its fields},"readOn":"anywhere" or "<machine>"}. '
  + 'A person reads it on a card: "Goal: <number> <measure>", then one cell for each check with the number it read. So the number each check reads is the very thing "measure" names. Count one kind of thing: never add different faults into one number, and never print 0 or 1 for a yes or no. '
  + 'Prefer a count that moves (files left, machines ready, steps that work) to "yes", which shows no progress. Never set a target that is always true, such as 0 or more. '
  + 'Use the smallest count that would show the fault, at the rate the case really happens, and name in the line\'s detail the kinds of case it must include (100 pushes, merges among them). When live cases are few, replay recorded ones. '
  + 'Name the kind of every new proof with "kind", how its number is drawn: "count" (a number that moves to its goal), "streak" (good cases in a row), "list" (named things, each done or left) or "before-after" (the value now beside the value at filing). '
  + 'For a list or a streak, also give "items": {"path":"<dotted path to the list, empty for the whole text>","name":"<path inside one item>","ok":"<path inside one item>","is":"<the text of ok that passes; leave out when ok is true or false>","url":"<path inside one item to a link; optional>"}, so the card names each one. Items are read from JSON: the source gives JSON and its "select" is field:<path> or count:<path>, never number or match, and judged-text has none. '
  + 'Say in the line\'s detail what a miss does. A real fault (a leak, a wrong block) sets the count back to 0: the command prints how many of the newest cases in a row were clean, and "measure" says "in a row". A weaker result (one slow push) adds nothing and resets nothing: the command prints the total of good cases, and the text of "read" says that misses are left out. '
  + 'Count cases, not time. One check-in meets it by default: give "window":null. Give a window, {"count":<n>,"unit":"<minutes|hours|days>","reason":"<why no case can be counted>"}, '
  + 'only when no case can be counted, as short as the claim allows, and never beside a command that already looks back over hours or days. '
  + 'A proof measures from the day it is filed and never waits for a merge, a ticket or a release: before the work lands it reads the low number that is true now. '
  + 'For a source code reads, use a clock of every 15 minutes or faster, or every hour when it calls GitHub (every proof and build shares one GitHub limit), {"type":"clock","every":<n>,"unit":"<minutes|hours|days>"}: code reads it, so it costs nothing. '
  + 'Use an event trigger, {"type":"event","event":"<ticket-done|pr-merged|ci-finished|release-published|run-ended|report-landed>"} '
  + '(or {"type":"event","event":"proof-met","line":"<line key>"} to wait for another line\'s proof), only for a judged-text source. '
  + 'A proof never checks that a ticket closed. '
  + 'A proof that watches a live limit (free disk, memory, CPU, a queue that must stay under a bound) is a command source whose command prints only that number, with a number target and a clock of every 10 minutes or faster, {"type":"clock","every":5,"unit":"minutes"}, and a window with its reason when the limit must keep holding: on "engine Mac" the engine runs that command itself, with no model, so a fast clock costs nothing. '
  + 'The source types and their fields: pull-request (repo, number), ci-check (repo, workflow, branch), github-query (repo or owner, query: owner names a user or organisation for a search with no repository), web-page (url, read), '
  + 'file (path, read), command (command, read), board-query (query), metric (provider, name), judged-text (text, question, evidence). '
  + 'A judged-text source also gives "evidence": 1 to 5 typed sources, each with its fields and a selector, that code reads and fingerprints; an agent reads the question only when the fingerprint changed, so evidence code cannot read is refused. A file or command in it needs readOn "engine Mac". '
  + 'Every source except judged-text also gives "select", the selector code reads it by, so no model session reads it: number (a command that prints one number), field:<path> (a JSON field of what the source gives; field:<path>=<text> is 1 when it equals the text), count:<path> (the length of a JSON list) or match:<regex> (the number of lines that match); a proof with no selector is refused, and judged-text is only for what no selector can read. '
  + 'Give "measure", at most 120 characters of plain words a person reads after "Goal:" without the line or the source. For a number target it follows the number ("emails sent to other people without your approval"); for "yes" it is the whole claim ("one fixed address opens any page with real data"). Name the thing and whom it touches, never a file, endpoint or ticket id, and never the number, the window or how often it is checked. '
  + 'A file or command source is read on a named machine of the engine\'s settings; every other source is read "anywhere". '
  + 'For example {"target":{"comparison":">=","number":50,"unit":"count"},"window":null,"trigger":{"type":"clock","every":15,"unit":"minutes"},"source":{"type":"command","command":"clean-pushes --in-a-row","read":"the newest pushes in a row with no leak","select":"number"},"readOn":"engine Mac","measure":"pushes in a row leak nothing private"}. '
  + 'A proof with a missing field, a source whose fields are not filled, a machine the engine does not know, or a window with no reason is refused.';

// The faults of proofFaults as one sentence: "window.reason: missing: a window always gives its reason; readOn: ...".
export const faultText = faults => faults.map(f => `${f.field}: ${f.reason}`).join('; ');

// A proof's source as one line of text, kept on each check-in: its type, its fields and, for a local source, the machine it is read on.
export const sourceText = p => `${p.source.type} ${[...(SOURCES[p.source.type]?.scope ?? []), ...(SOURCES[p.source.type]?.fields ?? []), ...(SOURCES[p.source.type]?.select ? ['select'] : [])].filter(k => k in p.source).map(k => p.source[k]).join(' ')}${p.readOn === 'anywhere' ? '' : ` on ${p.readOn}`}`;

// What an edit of a typed proof changed: [{ field, from, to }] for each top field whose value differs (from: null for a new proof).
export function proofChanges(was, now) {
  return FIELDS.filter(k => JSON.stringify(was?.[k] ?? null) !== JSON.stringify(now?.[k] ?? null)).map(k => ({ field: k, from: was?.[k] ?? null, to: now?.[k] ?? null }));
}

// Each way an edit loosens a proof, one sentence each; empty when it only tightens or changes nothing a bar holds (owner, 2026-12-20:
// only the owner loosens). A lower bar on the target: a value meets the new target and not the old one (a "yes" turned into a number,
// or a new unit, counts as lower: the old bar cannot be compared). A shorter window, or a window taken off.
export function loosenings(was, now) {
  const out = [];
  if (!was) return out;
  const a = was.target, b = now.target;
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    if (a === 'yes' || b === 'yes' || a.unit !== b.unit) out.push('the target changes kind or unit, so its bar cannot be compared');
    else {
      const lo = Math.min(a.number, b.number), hi = Math.max(a.number, b.number), d = hi > lo ? (hi - lo) / 2 : 1;
      const easier = [lo - d, lo, lo + d, hi, hi + d].find(v => meets(b, v) && !meets(a, v));
      if (easier !== undefined) out.push(`the target ${b.comparison} ${b.number} is met by ${easier}, which ${a.comparison} ${a.number} is not`);
    }
  }
  if (was.source?.type && was.source.type !== 'judged-text' && now.source?.type === 'judged-text') out.push('the source moves from a typed source to judged-text, which counts as an agent read of a line code can read');
  if (was.window && !now.window) out.push('the window is taken off');
  else if (was.window && windowMs(now.window) < windowMs(was.window)) out.push(`the window is shorter: ${now.window.count} ${now.window.unit}, was ${was.window.count} ${was.window.unit}`);
  return out;
}

// A line's proof as the API gives it (GET /api/tickets/:id): { proof, state, waitsOn, reason, lock: { locked, waitsFor }, checkIns,
// edits, baseline, stalled, goalDate }, or null with no proof. l: the line with its live state (`live`, src/proof-watch.mjs stateOf,
// else its mark), its lock (locked, waitsFor), its stored check-ins (samples) and, each optional, waitsOn (what the close gate holds it
// on), firstDone (ms the first build ticket under it was done, or null) and goalDate (ms). The state is one of STATES: locked while a
// build ticket under the line is open, met when its proof or a review met it, else waiting. waitsOn, baseline and stalled are
// src/proof-panel.mjs; the last two read the values of the source as it is now. Each check-in is checkInOf of a stored row with its
// source, `got` (when the engine last stored it) and `counts`: false for one made at or before the count restarted (a new source, or
// the lock opening) that no later read confirms (countedOf), and for a manual one (`manual: true`, a check the owner asked for).
export function typedView(l, now) {
  if (!l.proof) return null;
  const counted = new Set(countedOf(l, l.samples ?? [])), s = l.live ?? l.mark;
  const state = l.locked && l.state !== 'met' ? 'locked' : l.state === 'met' || s?.state === 'met' ? 'met' : 'waiting';
  const checkIns = (l.samples ?? []).map(r => ({ row: r, c: checkInOf(r) })).filter(x => x.c)
    .map(({ row, c }) => ({ ...c, ...(row.source != null ? { source: row.source } : {}), ...(Number.isFinite(row.got) ? { got: row.got } : {}), ...(row.manual ? { manual: true } : {}), ...(row.by === 'owner' ? { by: 'owner' } : {}),
      counts: !row.manual && counted.has(row) }));
  const source = sourceText(l.proof);
  const values = checkIns.filter(c => c.kind === 'value' && !c.manual && (c.source ?? source) === source && c.made <= now).sort((a, b) => a.made - b.made);
  const proven = proofState(l.proof, (l.samples ?? []).filter(r => counted.has(r) && !r.manual), now);
  const waits = waitsOn(state, { given: l.waitsOn ?? l.live?.waitsOn, proven, waitsFor: l.waitsFor ?? 0 });
  return { proof: l.proof, state, waitsOn: waits, reason: s?.reason ?? null, lock: { locked: !!l.locked, waitsFor: l.waitsFor ?? 0 }, checkIns, edits: l.edits ?? [],
    baseline: baseline(values, l.firstDone), stalled: stalled(values, waits, now), goalDate: l.goalDate ?? null };
}
