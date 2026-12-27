// Where a job may run. A job declares what it needs, a place declares what it has, and there is one rule: a job may run where `has`
// covers `needs`. A name is only text here: no code knows one. Pure data in, except the need a step gave in its own answer (NEED).
//   has: what each place has by name. The engine machine has the signed-in browser, the board data, the live engine, a Mac, its desktop apps and time for a long run; the other machine is a Mac too (its sheet says so);
//   a cell has only the repositories railwayOnly names. The sheet of each machine (src/sheets.mjs) says the rest. No setting writes a list.
//   needs: only from a declared field: `needs` of a kind of job (src/job-kinds.json), of a runbook step or of a repository
//   (adapters.repos), a ticket label `needs:<name>`, and `needs` of a step's own blocked answer. Never from the words of a message.
// remoteSlots.railwayOnly is read as the same data: each repository named needs `repo:<name>`, and only the cells have it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { kindNeeds } from './job-kinds.mjs';
import { readBrowser } from './browser-field.mjs';

export const PLACES = { here: 'this machine', other: 'the other machine', cells: 'a Railway cell' };
const HAS = JSON.parse(readFileSync(new URL('./places.json', import.meta.url), 'utf8')); // what each place has by name: data, never a name in code
const only = repos => (repos ?? []).map(r => `repo:${r}`);

// What a machine's own sheet says it has: each flag the sheet holds as true gives its name, a Mac sheet gives a Mac, and no time limit gives a
// long run. A flag a sheet leaves out or sets false gives nothing, and `lacks` of the sheet gives the reason of each thing the machine lacks.
export const hasFromSheet = sheet => {
  const n = HAS.sheet, out = [];
  for (const k of ['browser', 'board', 'engine', 'app']) if (sheet?.[k] === true) out.push(n[k]);
  if (sheet?.os === 'mac') out.push(n.mac);
  if (sheet && sheet.minutes === null) out.push(n.long);
  return out;
};
// The things a sheet's checks say its machine lacks, each with its reason: [{ name, why }].
export const lackedBySheet = sheet => {
  const has = hasFromSheet(sheet);
  return Object.values(HAS.sheet).filter(x => !has.includes(x)).map(name => ({ name, why: String(sheet?.lacks?.[name] ?? 'its check does not report it').slice(0, 200) }));
};
export const hasOf = (r = {}) => Object.fromEntries(Object.keys(PLACES).map(p => [p, [...HAS[p], ...(p === 'cells' ? only(r.railwayOnly) : [])]]));
// The needs of each repository, by its key: its own setting and railwayOnly.
export const repoNeedsOf = (r = {}, repos = {}) => {
  const out = Object.fromEntries((r.railwayOnly ?? []).map(k => [k, only([k])]));
  for (const [k, x] of Object.entries(repos ?? {})) if (x?.needs?.length) out[k] = [...(out[k] ?? []), ...x.needs];
  return out;
};
// The needs of each job, by its runbook id: those of its kind and of its agent steps, and of the runbooks it reaches through workflow steps. One place
// is chosen for a whole run, so one step's need is the run's.
export function jobNeedsOf(runbooks = {}) {
  const of = (id, seen) => {
    if (seen.has(id) || !Object.hasOwn(runbooks, id)) return [];
    seen.add(id);
    return [...kindNeeds(id), ...(runbooks[id].steps ?? []).flatMap(s => (s.kind === 'workflow' ? of(s.workflow, seen) : s.needs ?? []))];
  };
  return Object.fromEntries(Object.keys(runbooks).map(id => [id, [...new Set(of(id, new Set()))]]).filter(([, n]) => n.length));
}

// need:<ticket id> = { needs, why, step, at, text, answers }: what a step of the ticket said it needs. It counts for every later run of
// the ticket, until the ticket is over, its text changes or a person answers on it (dropNeeds): then the ticket is judged anew.
// needlog:<ticket id> = [{ at, needs }], the newest last: each time that row was written (its names) or dropped (none), so a later look
// knows what counted at a time (src/old-marks.mjs). The note below is written once for each list, so it cannot say that.
export const NEED = 'need:', NEED_LOG = 'needlog:';
const LOG_ROWS = 20, LOG_KEPT_MS = 2 * 86_400_000;
export function needLog(db, id) { try { return JSON.parse(db.kv(`${NEED_LOG}${id}`) ?? 'null'); } catch { return null; } }
const logNeed = (db, id, needs) => db.kv(`${NEED_LOG}${id}`, JSON.stringify([...(needLog(db, id) ?? []), { at: db.now(), needs }].slice(-LOG_ROWS)));
const textOf = t => (t ? createHash('sha1').update(`${t.title}\n${t.body ?? ''}`).digest('hex').slice(0, 12) : null);
const answersOf = (db, id) => db.entries(id, 'answer').length;
export function needRow(db, id) { try { return JSON.parse(db.kv(`${NEED}${id}`) ?? 'null'); } catch { return null; } }
export function recordNeed(db, id, names, { why = '', step = null } = {}) {
  const needs = [...new Set([...(needRow(db, id)?.needs ?? []), ...names])];
  db.kv(`${NEED}${id}`, JSON.stringify({ needs, why: String(why).slice(0, 500), step, at: db.now(), text: textOf(db.ticket(id)), answers: answersOf(db, id) }));
  logNeed(db, id, needs);
  // The ticket says it too, once for each list of names, also after another machine took the run.
  db.addEntry({ ticket: id, kind: 'note', key: `needs:${id}:${needs.join(',')}`, body: { text: `${step ? `The step ${step}` : 'A step'} needs ${names.join(', ')}, which its machine lacks${why ? `: ${String(why).slice(0, 500)}` : ''}` } });
}
export function dropNeeds(db, over) {
  for (const key of db.kvKeys(NEED)) {
    const id = key.slice(NEED.length), row = needRow(db, id);
    if (!row || over(id) || row.text !== textOf(db.ticket(id)) || answersOf(db, id) > row.answers) { db.kvDelete(key); logNeed(db, id, []); }
  }
  for (const key of db.kvKeys(NEED_LOG)) {
    const last = needLog(db, key.slice(NEED_LOG.length))?.at(-1);
    if (!last || (!last.needs.length && last.at < db.now() - LOG_KEPT_MS)) db.kvDelete(key);
  }
}

// What the runs of this ticket need. remote: the remote slots as the engine reads them (adapters/agent/remote.mjs remoteOf, reachOf).
// A `needs:<name>` label that is off the list is dropped, and the ticket gets one note that names the label (the same list as a step's answer).
export const needsOf = (db, ticket, remote) => [...new Set([
  ...(remote?.repoNeeds?.[ticket?.repo] ?? []), ...(remote?.jobNeeds?.[ticket?.job] ?? []),
  ...labelNeeds(db, ticket, remote), ...blockNeeds(db, ticket),
  ...(ticket?.id ? rowNeeds(db, remote, ticket.id) : [])])];
function labelNeeds(db, ticket, remote) {
  const names = (ticket?.labels ?? []).filter(l => /^needs:\S/.test(l)).map(l => l.slice('needs:'.length));
  if (!remote?.has) return names;
  const odd = names.filter(n => !listedNeeds(remote).has(n));
  if (odd.length && ticket?.id) { try { for (const n of odd) db.addEntry({ ticket: ticket.id, kind: 'note', key: `needs-label:${ticket.id}:${n}`, body: { text: `The label "needs:${n}" is off the list of needs, so it is ignored. Name a need from the list.` } }); } catch {} }
  return names.filter(n => !odd.includes(n));
}
// A ticket's `browser` block (src/browser-field.mjs) gives the need the sheet's browser flag stands for: the name is data (places.json). Its
// words never give or take it. A block that is not valid JSON gives nothing and one note on the ticket that names its line.
function blockNeeds(db, ticket) {
  const r = ticket?.body ? readBrowser(ticket.body) : { found: false };
  if (!r.found) return [];
  if (r.fault && ticket.id) { try { db.addEntry({ ticket: ticket.id, kind: 'note', key: `browser-block:${ticket.id}:${r.line}:${r.fault.length}`, body: { text: `The browser block is a fault: ${r.fault}` } }); } catch {} }
  return r.fault ? [] : [HAS.sheet.browser];
}
// The one list of needs: every name a place has. A step names a need only from it; any other name is refused with the name.
export const listedNeeds = remote => new Set(Object.values(remote?.has ?? {}).flat());
// The same list without a machine at hand: every name a place has by name, and any `repo:<name>` (a name only a cell has, by railwayOnly).
const KNOWN = new Set([...HAS.here, ...HAS.other, ...HAS.cells, ...Object.values(HAS.sheet)]);
export const knownNeed = n => KNOWN.has(n) || String(n).startsWith('repo:');
export const unlisted = (remote, needs) => [needs].flat().filter(n => !listedNeeds(remote).has(n));
export const lacking = (remote, place, needs) => needs.filter(n => !(remote?.has?.[place] ?? []).includes(n));
// The ticket has a pull request that is not merged (a run recorded it, and the engine has not recorded it as merged).
export function hasOpenPull(db, id) {
  const runs = db.runsOf(id), merged = new Set(runs.flatMap(r => db.eventsKeyed(`engine:merged:${r.id}:`)).map(e => Number(e.key.split(':').at(-1))));
  return runs.some(r => { const n = db.pr(r.id); return n !== null && n !== undefined && !merged.has(Number(n)); });
}
// What a step of the ticket named. A name no place has never holds a ticket that has an open pull request: its failed check goes to the agent.
const rowNeeds = (db, remote, id) => {
  const names = needRow(db, id)?.needs ?? [];
  return remote && names.length && hasOpenPull(db, id) ? names.filter(n => Object.keys(PLACES).some(p => !lacking(remote, p, [n]).length)) : names;
};
// The rule. With remote slots off there is one place, and nothing is placed.
export const mayRun = (db, ticket, remote, place) => !remote || !lacking(remote, place, needsOf(db, ticket, remote)).length;
export const placeKind = at => (at === 'remote' ? 'other' : String(at ?? '').startsWith('burst:') ? 'cells' : 'here');

// ---- The check of a sheet: what one machine says it can host (src/sheets.mjs). A sheet places nothing.
export const SHEET_FIELDS = ['os', 'repos', 'minutes', 'browser', 'board', 'rewrite', 'vault', 'build'];
// Fields a sheet may add: `engine` and `app` (true or false: the live engine can be reached; the desktop app is installed) and `lacks`
// (each thing the machine lacks, with its reason). A sheet that leaves them out says the machine lacks them.
export const SHEET_EXTRA = ['engine', 'app', 'lacks'];
const FLAGS = ['browser', 'board', 'rewrite', 'vault'];
const bad = (field, why) => { throw new Error(`sheet field "${field}" ${why}`); };

// Refuses the whole sheet and names the field: an unknown field, a missing field, an empty `repos` or a value that names nothing real.
export function checkSheet(sheet, { repos = [] } = {}) {
  if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) throw new Error('sheet is not an object');
  for (const k of Object.keys(sheet)) if (!SHEET_FIELDS.includes(k) && !SHEET_EXTRA.includes(k)) bad(k, 'is not a known field');
  for (const k of SHEET_FIELDS) if (!(k in sheet)) bad(k, 'is missing');
  if (!['mac', 'linux'].includes(sheet.os)) bad('os', 'is not mac or linux');
  if (!Array.isArray(sheet.repos) || !sheet.repos.length) bad('repos', 'is empty');
  for (const r of sheet.repos) if (!repos.includes(r)) bad('repos', `names a repository that does not exist: ${r}`);
  if (sheet.minutes !== null && !(Number.isInteger(sheet.minutes) && sheet.minutes > 0)) bad('minutes', 'is not null or a whole number above 0');
  for (const k of FLAGS) if (typeof sheet[k] !== 'boolean') bad(k, 'is not true or false');
  for (const k of ['engine', 'app']) if (k in sheet && typeof sheet[k] !== 'boolean') bad(k, 'is not true or false');
  if ('lacks' in sheet && !(sheet.lacks && typeof sheet.lacks === 'object' && !Array.isArray(sheet.lacks) && Object.values(sheet.lacks).every(v => typeof v === 'string'))) bad('lacks', 'is not a list of reasons');
  if (typeof sheet.build !== 'string' || !sheet.build.trim()) bad('build', 'is empty');
  return sheet;
}
