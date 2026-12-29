// Ask for npm setup once, when the release is ready.
// A build that needs npm setup gives typed fields with its blocked answer ("npm": { package, repo, workflow, environment? }). The engine writes
// the one card text from them, reads the npm registry and its own records first, and asks the owner only when no setup is finished, none runs
// and the package is not put off. Records live in `entries` of kind `npm-setup`, never anywhere else:
//   npm-setup:record:<package>:<n>  { package, via: 'card'|'hand', state: 'running'|'failed'|'set-up'|'published', startedAt, setUpAt?, publishedAt?, version?, steps? }
//   via is 'card' only for a setup the owner's press started on a real ticket; a test or planted ticket, a setup finished by hand and a skipped step make it 'hand'.
//   published is written by src/npm-publish.mjs and nowhere else.
//   the put-off of a package is a row of the one Not now store (src/not-now.mjs), under the key npm:<package>
//   npm-setup:asked:<package>:<n>   { package, ticket, state: 'asked'|'ended' }   the tickets that asked, and the ones put off
// A registry that cannot be read is unread and is read again; it is never taken as "not on npm".

import { startAgain } from './follow-up.mjs';
import { pickMachine } from './npm-machine.mjs';
import { isTestTicket } from './test-ticket.mjs';
import { isOff as offOf, setOff as putOff, ownerStarted } from './not-now.mjs';
import { CLOSED_STAGE } from './stage.mjs';

export const SET_UP = 'Set up npm', NOT_NOW = 'Not now';
export const KIND = 'npm-setup';
export const TWO_DAYS = 2 * 86_400_000;
export const RECHECK_MS = 10 * 60_000;
const NAME = /^(@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/, REPO = /^[\w.-]+\/[\w.-]+$/, FILE = /^[\w.-]+\.ya?ml$/;
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

// The faults of the typed fields, each naming its field. The environment may be empty.
export function npmFaults(npm) {
  if (!npm || typeof npm !== 'object' || Array.isArray(npm)) return ['"npm" is missing: give { "package", "repo", "workflow", "environment" }'];
  const out = [];
  const need = (field, ok, what) => {
    const v = npm[field];
    if (v === undefined || v === null || String(v).trim() === '') out.push(`"npm.${field}" is missing (${what})`);
    else if (typeof v !== 'string' || !ok.test(v.trim())) out.push(`"npm.${field}" is not valid (${what})`);
  };
  need('package', NAME, 'the package name on npm');
  need('repo', REPO, 'the GitHub repository as owner/name');
  need('workflow', FILE, 'the workflow file name in .github/workflows, such as release.yml');
  if (npm.environment !== undefined && npm.environment !== null && typeof npm.environment !== 'string') out.push('"npm.environment" is not valid (a name, or empty)');
  return out;
}
export const fieldsOf = npm => ({ package: npm.package.trim(), repo: npm.repo.trim(), workflow: npm.workflow.trim(), environment: String(npm.environment ?? '').trim() });
export const NPM_BACK = faults => `The npm setup question was refused: ${faults.join('; ')}. Ask only after your other release checks passed, and give the typed fields "npm": {"package","repo","workflow","environment"} (the environment may be empty). The engine writes the card text from them. If this is not an npm setup question, send it again with "npm": false. Send the whole RESULT line again.`;

// A question with no typed "npm" field that still asks about npm setup in its own words (npm trust, a trusted publisher, npm publish).
const SETUP_WORDS = /\bnpm\s+trust\b|trusted[\s-]+publish|\bnpm\s+publish\b|npm\s+setup/i;
export function untypedNpmSetup(q) {
  if (!q || q.npm !== undefined) return false;
  const parts = [q.text, q.body, ...(q.choices ?? []).flatMap(c => (typeof c === 'string' ? [c] : [c?.label, c?.description])), ...(q.commands ?? [])];
  return SETUP_WORDS.test(parts.filter(x => typeof x === 'string').join('\n'));
}

// The one card text of an npm setup, the same for every ask.
export function npmCard(n, pick = null) {
  const f = fieldsOf(n);
  return {
    text: `Set up npm publishing for ${f.package}?`,
    body: [`The release of ${f.package} is ready and npm does not trust its workflow yet.`, `Repository: ${f.repo}`, `Workflow: ${f.workflow}`, `Environment: ${f.environment || 'none'}`,
      `${SET_UP} lets that workflow publish ${f.package}. ${NOT_NOW} holds every release of it until you start the setup from its row.`].join('\n'),
    choices: [
      { label: SET_UP, description: `Gives ${f.repo} the right to publish ${f.package}, then the release runs.` },
      { label: NOT_NOW, description: `Parks this ticket with no release, and every later ticket for ${f.package} asks nothing.` }],
    suggestion: SET_UP,
    class: 'accounts',
    npm: f,
    // The machine that runs the setup, or the reason why none can (src/npm-run.mjs pickMachine).
    ...(pick?.machine ? { machine: pick.machine } : pick?.none ? { noMachine: pick.none } : {}),
  };
}

// ---- records
const rows = (db, prefix) => db.keyed(prefix).map(e => ({ ...e.body, key: e.key, at: e.at, ticket: e.ticket }));
const seq = r => Number(r.key.split(':').at(-1));
const inOrder = list => list.sort((a, b) => seq(a) - seq(b));
export const recordsOf = (db, pkg) => inOrder(rows(db, `npm-setup:record:${pkg}:`));
// Each ticket that asked, with its newest state.
export const askedOf = (db, pkg) => [...new Map(inOrder(rows(db, `npm-setup:asked:${pkg}:`)).map(r => [r.ticket, r])).values()];
export const isOff = (db, pkg) => offOf(db, `npm:${pkg}`);
const nextKey = (db, prefix) => `${prefix}${db.keyed(prefix).length + 1}`;

// A setup is finished when its record is published, or set up for less than 2 days (an older one has expired at npm).
export const finished = (db, pkg, now) => recordsOf(db, pkg).some(r => r.state === 'published' || (r.state === 'set-up' && now - (r.setUpAt ?? r.at) < TWO_DAYS));
export const running = (db, pkg) => { const last = recordsOf(db, pkg).at(-1); return last?.state === 'running'; };

export function record(db, ticket, pkg, body) {
  db.addEntry({ ticket, kind: KIND, key: nextKey(db, `npm-setup:record:${pkg}:`), body: { package: pkg, via: 'card', ...body, ...(isTestTicket(ticket) ? { via: 'hand' } : {}) } });
}
// The progress of a setup: running, failed, set-up or published, with its step time and version.
export function advance(db, pkg, state, { version = null } = {}) {
  const last = recordsOf(db, pkg).at(-1);
  if (!last) return false;
  const at = db.now(), time = { running: 'startedAt', failed: 'failedAt', 'set-up': 'setUpAt', published: 'publishedAt' }[state];
  if (!time) return false;
  const { key: _k, at: _a, ticket: _t, ...body } = last;
  db.addEntry({ ticket: last.ticket, kind: KIND, key: nextKey(db, `npm-setup:record:${pkg}:`), body: { ...body, state, [time]: at, ...(version ? { version } : {}) } });
  return true;
}
// One step of a setup, kept in the record of the package: { steps: { <id>: { at, done, skipped?, version?, runs? } }, approve?, failed? }.
// A new row, like advance: the newest row is the state. approve: the address npm gave for the owner's approval (null once approved).
export function advanceSteps(db, pkg, { step, state, skipped, version, runs, approve, failed, partial, via, machine } = {}) {
  const last = recordsOf(db, pkg).at(-1);
  if (!last) return false;
  const at = db.now(), { key: _k, at: _a, ticket: _t, ...body } = last, steps = { ...(last.steps ?? {}) };
  if (step) steps[step] = { at, done: !partial, ...(skipped ? { skipped: true } : {}), ...(runs ? { runs } : {}) };
  const time = state && state !== last.state ? { running: 'startedAt', failed: 'failedAt', 'set-up': 'setUpAt', published: 'publishedAt' }[state] : null;
  const next = { ...body, steps, ...(state ? { state } : {}), ...(time ? { [time]: at } : {}), ...(version ? { version } : {}), ...(via ? { via } : {}) };
  if (approve !== undefined) { if (approve) next.approve = approve; else delete next.approve; }
  if (failed !== undefined) { if (failed) next.failed = failed; else delete next.failed; }
  if (machine) next.machine = machine;
  db.addEntry({ ticket: last.ticket, kind: KIND, key: nextKey(db, `npm-setup:record:${pkg}:`), body: next });
  showSetup(db, pkg);
  return true;
}

// ---- what the open question shows
// The four steps the card lists, in order, with the id each has in the record (the `check` step before them is not shown).
export const CARD_STEPS = [['sign-in', 'Signed in to npm'], ['claim', 'Claim the name'], ['trust', 'Add the trusted publisher'], ['release', 'Start the release']];
// body.npm of the card: the typed fields, then { state: 'ready'|'running'|'failed'|'done', steps: [{ id, label, state: 'waiting'|'running'|'done'|'failed', reason? }],
// url? (npm's approval page, while npm waits), canRun, why? (when it cannot run), error?, run? (the release run's address) }. The steps of the record are the source.
export function cardOf(fields, rec, noMachine = null) {
  const steps = rec?.steps ?? {}, failed = rec?.state === 'failed' ? rec.failed : null, ids = CARD_STEPS.map(([id]) => id);
  const at = failed ? (ids.includes(failed.step) ? failed.step : ids.find(i => !steps[i]?.done)) : null;
  const running = rec?.state === 'running' ? ids.find(i => !steps[i]?.done) : null;
  const list = CARD_STEPS.map(([id, label]) => {
    const state = steps[id]?.done ? 'done' : id === at ? 'failed' : id === running ? 'running' : 'waiting';
    return { id, label, state, ...(state === 'failed' ? { reason: failed.reason } : {}) };
  });
  const state = !rec ? 'ready' : rec.state === 'running' ? 'running' : rec.state === 'failed' ? 'failed' : 'done';
  const canRun = rec?.machine ? rec.machine.canRun !== false : !noMachine, why = canRun ? null : (rec?.machine?.why ?? noMachine), runs = Object.values(steps.release?.runs ?? {});
  return { ...fields, state, steps: list, canRun, ...(why ? { why } : {}), ...(rec?.approve ? { url: rec.approve } : {}), ...(failed ? { error: failed.reason } : {}), ...(runs.length ? { run: runs[0] } : {}) };
}
// Show the state of the setup of a package on each open question that is its card. The entry of the question never changes; its view does.
export function showSetup(db, pkg) {
  const rec = recordsOf(db, pkg).at(-1);
  if (!rec) return;
  for (const t of new Set([rec.ticket, ...askedOf(db, pkg).map(a => a.ticket)].filter(Boolean))) {
    const q = db.openQuestion(t), n = q?.body?.npm;
    if (!n || n.package !== pkg) continue;
    db.setQuestionView(t, q.round, { ...(db.questionView(t, q.round) ?? {}), npm: cardOf({ package: n.package, repo: n.repo, workflow: n.workflow, environment: n.environment }, rec, q.body.noMachine ?? null) });
  }
}
const setOff = (db, ticket, pkg, off, info) => putOff(db, ticket, `npm:${pkg}`, off, info);
const markAsked = (db, ticket, pkg, state) => db.addEntry({ ticket, kind: KIND, key: nextKey(db, `npm-setup:asked:${pkg}:`), body: { package: pkg, ticket, state } });

// ---- the decision before a card is raised
// Reads the registry and the repository. unread: a fault that was not an answer (the step waits and reads again).
async function ownFaults(f, ticket, adapters) {
  const hub = adapters.githubFor?.(ticket) ?? adapters.github, slug = hub?.slug;
  if (!slug || !same(slug, f.repo)) return [`the repository ${f.repo} is not this ticket's own (${slug ?? 'none'}): name the repository the ticket builds in`];
  const out = [], flow = await hub.fileText(`.github/workflows/${f.workflow}`);
  if (flow === null) out.push(`the workflow file .github/workflows/${f.workflow} is not on the default branch of ${f.repo}`);
  const text = await hub.fileText('package.json');
  let name = null;
  try { name = JSON.parse(text ?? 'null')?.name ?? null; } catch { /* a package.json that does not parse names nothing */ }
  if (name !== f.package) out.push(`the package.json of ${f.repo} names ${name ? `"${name}"` : 'no package'}, not "${f.package}"`);
  return out;
}

// { back } the fields or the repository are wrong: the reason goes to the build. { go } no card: set up already. { off } put off by the owner.
// { wait } read again later. { join } another ticket's open card. { card } raise this one.
export async function npmGate(db, ticket, npm, adapters = {}) {
  const faults = npmFaults(npm);
  if (faults.length) return { back: NPM_BACK(faults) };
  const f = fieldsOf(npm), now = db.now();
  if (isOff(db, f.package)) return { off: f };
  if (finished(db, f.package, now)) return { go: `npm setup of ${f.package} is finished` };
  if (running(db, f.package)) return { wait: `the npm setup of ${f.package} runs`, ms: RECHECK_MS };
  let seen;
  try { seen = await adapters.npm?.registry?.(f.package); } catch (e) { return { wait: `the npm registry could not be read (${String(e?.message ?? e).slice(0, 200)}): unread, read again`, ms: RECHECK_MS }; }
  if (!seen) return { wait: 'the npm registry was not read: unread, read again', ms: RECHECK_MS };
  if (seen.found && seen.latest?.publishedBy === 'trusted-publisher' && same(seen.latest.repository, f.repo)) return { go: `npm shows ${f.package} ${seen.latest.version} published by a trusted publisher from ${f.repo}` };
  let wrong;
  try { wrong = await ownFaults(f, ticket, adapters); } catch (e) { return { wait: `${f.repo} could not be read (${String(e?.message ?? e).slice(0, 200)}): unread, read again`, ms: RECHECK_MS }; }
  if (wrong.length) return { back: `The npm setup question was refused: ${wrong.join('; ')}. Fix it in the repository or in the typed fields, then ask again. Send the whole RESULT line again.` };
  for (const t of db.openQuestionIds()) {
    if (t === ticket.id) continue;
    const q = db.openQuestion(t);
    if (q?.body?.npm?.package === f.package) return { join: { ticket: t, round: q.round }, fields: f };
  }
  const pick = adapters.npmMachines ? pickMachine(await adapters.npmMachines()) : null;
  return { card: { ...npmCard(f, pick), evidence: [seen.found ? `npm lists ${f.package}${seen.latest ? ` at ${seen.latest.version}, not published by a trusted publisher from ${f.repo}` : ''}` : `npm does not list ${f.package} yet`, `${f.repo} holds .github/workflows/${f.workflow} and a package.json for ${f.package}`] }, fields: f };
}

// A ticket asked for this package: the asking is kept, so an answer reaches it and a later start reopens it.
// Whether a ticket ended for a package the owner still puts off: its work is parked, not done (src/runner.mjs).
export function putOffTicket(db, ticket) {
  const packages = new Set(db.keyed('npm-setup:asked:').map(e => e.body?.package).filter(Boolean));
  return [...packages].some(pkg => isOff(db, pkg) && askedOf(db, pkg).some(a => a.ticket === ticket && a.state === 'ended'));
}
export const noteAsked = (db, ticket, pkg) => markAsked(db, ticket, pkg, 'asked');

// ---- what the owner answers
export const putOffText = pkg => `npm setup for ${pkg} is put off by the owner. End this ticket without a release, say in your result that npm setup is put off by the owner, and leave nothing out and file no ticket for it.`;
export const setUpText = pkg => `The owner started the npm setup for ${pkg}. Run the release once the setup is done.`;

// The answer to a card: Not now puts the package off and ends each ticket that asked; Set up npm records a running setup.
export function answered(db, ticket, q, choice) {
  const f = q?.body?.npm;
  if (!f?.package) return false;
  const pkg = f.package, label = String(choice ?? '').trim().toLowerCase();
  const waiting = askedOf(db, pkg).filter(a => a.state === 'asked').map(a => a.ticket);
  const hold = [...new Set([ticket, ...waiting])];
  if (label === NOT_NOW.toLowerCase()) {
    setOff(db, ticket, pkg, true, { thing: `npm setup of ${pkg}`, choice: NOT_NOW, round: q.round, question: { text: q.body.text, body: q.body.body, choices: q.body.choices, suggestion: q.body.suggestion, evidence: q.body.evidence, class: q.body.class, npm: f, need: q.body.need } });
    for (const t of hold) { markAsked(db, t, pkg, 'ended'); db.addEntry({ ticket: t, kind: 'instruction', key: `npm-answer:${pkg}:${t}:${q.round}`, body: { text: putOffText(pkg) } }); }
    return true;
  }
  if (label === SET_UP.toLowerCase()) {
    setOff(db, ticket, pkg, false);
    if (!recordsOf(db, pkg).length || !running(db, pkg)) record(db, ticket, pkg, { state: 'running', startedAt: db.now(), fields: f });
    for (const t of hold) db.addEntry({ ticket: t, kind: 'instruction', key: `npm-answer:${pkg}:${t}:${q.round}`, body: { text: setUpText(pkg) } });
    return true;
  }
  return false;
}

// A ticket the engine ends because the package is put off: its note says so, and the build is told once.
export function endPutOff(db, ticket, pkg) {
  markAsked(db, ticket, pkg, 'ended');
  db.addEntry({ ticket, kind: 'note', key: `npm-off:${ticket}:${pkg}`, body: { text: `npm setup for ${pkg} is put off by the owner. No card is raised and no ticket is filed for it.` } });
  return putOffText(pkg);
}

// Set up npm on the quiet row: the put-off is cleared, a setup is recorded as running, and each ticket that was ended for it starts again,
// so its release runs after the setup. Returns the tickets that run it.
export async function startSetup(db, pkg, { adapters = {}, via = 'hand', fields = null } = {}) {
  const ended = askedOf(db, pkg).filter(a => a.state === 'ended').map(a => a.ticket);
  if (!isOff(db, pkg) && !ended.length) return [];
  const first = ended[0] ?? askedOf(db, pkg)[0]?.ticket;
  if (!first) return [];
  const at = db.keyed(`not-now:off:npm:${pkg}:`).length, all = [...new Set(ended)];
  const start = t => startAgain(db, t, adapters, { key: `npm:${pkg}:${at}`, text: setUpText(pkg) });
  // The new ticket of a done one is filed first: a filing that fails leaves the put-off and the records as they were.
  const filed = new Map();
  for (const t of all) if (db.ticket(t)?.stage === 'done') filed.set(t, await start(t));
  setOff(db, first, pkg, false);
  const opened = [];
  for (const t of all) {
    let id = filed.get(t);
    if (id) { markAsked(db, t, pkg, 'asked'); noteAsked(db, id, pkg); } // the new ticket asks now: the release and its notice go to it
    else {
      markAsked(db, t, pkg, 'asked');
      id = await start(t);
      if (id === t) ownerStarted(db, t);
      // A run that has not ended holds no park to lift: it gets the order all the same.
      else if (!id && db.ticket(t) && !CLOSED_STAGE.includes(db.ticket(t).stage)) id = t;
    }
    if (!id) continue;
    db.addEntry({ ticket: id, kind: 'instruction', key: `npm-start:${pkg}:${id}:${db.keyed(`npm-start:${pkg}:${id}:`).length + 1}`, body: { text: setUpText(pkg) } });
    opened.push(id);
  }
  if (!running(db, pkg)) record(db, opened[0] ?? first, pkg, { via: isTestTicket(first) ? 'hand' : via, state: 'running', startedAt: db.now(), ...(fields ? { fields } : {}) });
  return opened;
}
