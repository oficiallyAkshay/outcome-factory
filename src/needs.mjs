// The names of what a job needs and what a place has. They place nothing but a proof check and a review, which go only to a place whose
// sheet says it has what their kind needs (src/place.mjs placesOf): where any other run goes is one rule that reads no need
// (adapters/agent/cells.mjs placesLeft), and a place that cannot do the work fails the run there. The names tell the agent of a step what
// it may say it lacks (adapters/agent/remote.mjs needsNote), and a try records them (src/tries.mjs). A name is only text here: no code knows one.
//   has: what each place has by name. The engine machine has the signed-in browser, the board data, the live engine, a Mac, its desktop apps and time for a long run; the other machine is a Mac too (its sheet says so);
//   a cell has only the repositories railwayOnly names. The sheet of each machine (src/sheets.mjs) says the rest. No setting writes a list.
//   needs: only from a declared field: `needs` of a kind of job (src/job-kinds.json), of a runbook step or of a repository
//   (adapters.repos), and a ticket label `needs:<name>`. Never from the words of a message.
// remoteSlots.railwayOnly is read as the same data: each repository named needs `repo:<name>`, and only the cells have it.
import { readFileSync } from 'node:fs';
import { kindNeeds } from './job-kinds.mjs';
import { readBrowser } from './browser-field.mjs';
import { designDefaults } from './design-defaults.mjs';

export const PLACES = { here: 'this machine', other: 'the other machine', cells: 'a Railway cell' };
const HAS = JSON.parse(readFileSync(new URL('./places.json', import.meta.url), 'utf8')); // what each place has by name: data, never a name in code
export const LONG_RUN = HAS.sheet.long; // the need of a job longer than the other places stop it
export const BROWSER_NEED = HAS.sheet.browser; // the need a signed-in browser stands for
// The needs only this machine has by name: a remote attempt that ended blocked on one of them leaves the step here.
export const THIS_MAC_NEEDS = [HAS.sheet.long, HAS.sheet.engine, HAS.sheet.app, HAS.sheet.browser];
// The names only this machine has: every name of its sheet the other machine lacks (read from places.json, never listed in code).
export const onlyHereNeeds = () => [...new Set([...HAS.here, ...Object.values(HAS.sheet)])].filter(n => !HAS.other.includes(n));
const only = repos => (repos ?? []).map(r => `repo:${r}`);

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

// need:<ticket id> and needlog:<ticket id>: rows an earlier version kept of what a step said it needs. No version writes them now, and
// the engine start deletes them (src/old-marks.mjs dropOldMarks); `slots holds` and the old-marks check still read the names.
export const NEED = 'need:', NEED_LOG = 'needlog:';
export function needLog(db, id) { try { return db.kvJson(`${NEED_LOG}${id}`); } catch { return null; } }

// What the runs of this ticket need. remote: the remote slots as the engine reads them (adapters/agent/remote.mjs remoteOf, reachOf).
// A `needs:<name>` label that is off the list is dropped, and the ticket gets one note that names the label (the same list as a step's answer).
export const needsOf = (db, ticket, remote) => [...new Set([
  ...(remote?.repoNeeds?.[ticket?.repo] ?? []), ...(remote?.jobNeeds?.[ticket?.job] ?? []),
  ...labelNeeds(db, ticket, remote), ...blockNeeds(db, ticket, remote)])];
function labelNeeds(db, ticket, remote) {
  const names = (ticket?.labels ?? []).filter(l => /^needs:\S/.test(l)).map(l => l.slice('needs:'.length));
  if (!remote?.has) return names;
  const odd = names.filter(n => !listedNeeds(remote).has(n));
  if (odd.length && ticket?.id) { try { for (const n of odd) db.addEntry({ ticket: ticket.id, kind: 'note', key: `needs-label:${ticket.id}:${n}`, body: { text: `The label "needs:${n}" is off the list of needs, so it is ignored. Name a need from the list.` } }); } catch {} }
  return names.filter(n => !odd.includes(n));
}
// A ticket's `browser` block (src/browser-field.mjs) gives the need the sheet's browser flag stands for: the name is data (places.json). Its
// words never give or take it. A block that is not valid JSON gives nothing and one note on the ticket that names its line.
function blockNeeds(db, ticket, remote) {
  const r = ticket?.body ? readBrowser(ticket.body) : { found: false };
  // A design audit that names an app whose settings give `designDefaults.browser` needs the browser with no block of its own.
  if (!r.found) return designDefaults(ticket?.body, remote?.browserApps)?.browser ? [HAS.sheet.browser] : [];
  if (r.fault && ticket.id) { try { db.addEntry({ ticket: ticket.id, kind: 'note', key: `browser-block:${ticket.id}:${r.line}:${r.fault.length}`, body: { text: `The browser block is a fault: ${r.fault}` } }); } catch {} }
  return r.fault ? [] : [HAS.sheet.browser];
}
// The one list of needs: every name a place has. A step names a need only from it; any other name is refused with the name.
export const listedNeeds = remote => new Set(Object.values(remote?.has ?? {}).flat());
// The same list without a machine at hand: every name a place has by name, and any `repo:<name>` (a name only a cell has, by railwayOnly).
const KNOWN = new Set([...HAS.here, ...HAS.other, ...HAS.cells, ...Object.values(HAS.sheet)]);
export const knownNeed = n => KNOWN.has(n) || String(n).startsWith('repo:');
export const lacking = (remote, place, needs) => needs.filter(n => !(remote?.has?.[place] ?? []).includes(n));
// What a machine's own sheet adds to the names its place has: a flag that is true gives the name places.json ties to it, a Mac gives
// `mac`, and no time limit gives the long run. The sheet is the machine's word on itself, so it stands over the fixed list.
export const sheetNames = sheet => (!sheet ? [] : [
  ...Object.entries(HAS.sheet).filter(([flag]) => sheet[flag] === true).map(([, name]) => name),
  ...(sheet.os === 'mac' ? [HAS.sheet.mac] : []), ...(sheet.minutes === null ? [HAS.sheet.long] : [])]);
// ---- The check of a sheet: what one machine says it can host (src/sheets.mjs). A sheet places nothing.
export const SHEET_FIELDS = ['os', 'repos', 'minutes', 'browser', 'board', 'rewrite', 'vault', 'build'];
// Fields a sheet may add: `engine` and `app` (true or false: the live engine can be reached; the desktop app is installed) and `lacks`
// (each thing the machine lacks, with its reason). A sheet that leaves them out says the machine lacks them.
// `config` (one entry per config repository, by name: its commit, or null when the machine has no files of it, and whether that is main's).
export const SHEET_EXTRA = ['engine', 'app', 'lacks', 'config'];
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
  if ('config' in sheet && !(sheet.config && typeof sheet.config === 'object' && !Array.isArray(sheet.config) && Object.values(sheet.config).every(v => v && (v.commit === null || typeof v.commit === 'string') && typeof v.current === 'boolean'))) bad('config', 'is not a list of commits');
  if (typeof sheet.build !== 'string' || !sheet.build.trim()) bad('build', 'is empty');
  return sheet;
}
