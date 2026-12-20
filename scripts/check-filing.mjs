// Checks filed outcomes against docs/filing.md, as the running engine reads them: node scripts/check-filing.mjs <id>...
// Draft mode checks an unfiled outcome's text, from a file or stdin (-): node scripts/check-filing.mjs --draft <file>. A draft that
// names a repo: label is also checked against the running engine: the team's labels, adapters.repos and the work streams.
// Board mode checks every open outcome that has a Done-when list, and every open work ticket outside one: node scripts/check-filing.mjs --board
// Save mode is a Claude Code PreToolUse hook (.claude/settings.json): a tracker save of a new ticket under an outcome that misses a
// field exits 2 and names it, so the save never happens: node scripts/check-filing.mjs --save, the tool call on stdin.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { doneWhenDetail, tieOf } from '../src/stage.mjs';
import { statusKey } from '../adapters/tracker/core.mjs';
import { readProof, producerFault, cadenceFault, TICKET_ID } from '../src/proof.mjs';
import { lineTitleFaults, looseFaults } from '../src/filing-check.mjs';
import { crossingOf, crossingText } from '../src/ring.mjs';

const OPEN = ['open', 'held'];
const labelsOf = t => (t.labels ?? []).filter(l => l.startsWith('repo:'));
const lineProblems = (lines, say) => lineTitleFaults(lines).forEach(f => say(f.text));

// A line only a later outcome's ticket could meet: it names another ticket by its id, or waits for another outcome. Its step belongs
// on that later outcome, with the line: filed here, the two outcomes would wait on each other (2026-12-19).
const LATER = /\b(?:another|a later|the later|other|a second|the next) outcome\b|\b(?:once|after|until|when)\b.{0,60}\boutcomes?\b.{0,40}\b(?:ships?|lands?|merges?|is (?:built|done|live|shipped|merged)|delivers?)\b/i;

// The repo: labels a draft names, and its team from a `Team: <key>` row (none: the tracker's first team).
export const draftRepos = text => [...new Set([...String(text ?? '').matchAll(/\brepo:([a-z0-9][\w.-]*[a-z0-9]|[a-z0-9])/gi)].map(m => m[1]))];
export const draftTeam = text => /^[ \t]*(?:[-*][ \t]+)?Team:[ \t]*([A-Za-z0-9]+)[ \t]*$/m.exec(String(text ?? ''))?.[1];
const WINDOW = /^\d+\s+(?:minute|hour|day|week)s?$/i;

// The filing rules a draft can meet before anything is filed. live: what the engine read for it (GET /api/filing: team, labels,
// repos, key, streams, machines), null when the draft names no repository. Each prerequisite the engine needs is named at once, so a filing
// stops before any write rather than at the step that would fail.
export function draftProblems(text, live = null) {
  const out = [];
  const say = what => out.push(`draft: ${what}`);
  for (const repo of live ? draftRepos(text) : []) {
    if (live.labels && !live.labels.some(l => l.toLowerCase() === `repo:${repo}`.toLowerCase())) say(`label repo:${repo} is missing on team ${live.team}: create it before filing`);
    if (!live.repos.includes(repo)) say(`repository ${repo} has no key in adapters.repos of the engine config`);
    else if (live.key === 'repo' && !live.streams.some(s => s.values.includes(repo))) say(`repository ${repo} is in no work stream's values: add it to one`);
  }
  const rowed = doneWhenDetail(text, { rows: true });
  rowed.forEach((l, i) => {
    const { reason, proof } = readProof(l.rows);
    // A Proof row names what produces its evidence (src/proof.mjs producerFault): nothing would meet one that names no producer.
    const none = proof && producerFault(proof, { machines: live?.machines });
    if (none) say(`line ${i + 1} Proof row has no producer: ${none}`);
    // A long window or a sparse check is refused unless the row gives its reason (owner, 2026-12-19).
    const slow = cadenceFault(proof);
    if (slow) say(`line ${i + 1} Proof row: ${slow}`);
    if (!reason) return;
    const parts = /^[ \t]*(?:[-*][ \t]+)?Proof:(.*)$/im.exec(l.rows)?.[1].split(';').map(p => p.trim()) ?? [];
    say(parts.length && !parts.some(p => WINDOW.test(p)) ? `line ${i + 1} Proof row has no window: give "<N> <minutes|hours|days|weeks>" as its second part` : `line ${i + 1} Proof row: ${reason}`);
  });
  const lines = doneWhenDetail(text);
  if (!lines.length) say('no "Done when" list');
  lineProblems(lines, say);
  lines.forEach((l, i) => {
    // A Proof row may name the ticket that produces its evidence: that ticket id is its producer, not a later outcome's step.
    const said = (rowed[i]?.rows ?? '').split('\n').filter(r => !/^(?:[-*][ \t]+)?(?:Proof|After):/i.test(r)).join(' ');
    const t = `${l.text} ${said}`, hit = (t.match(TICKET_ID) ?? t.match(LATER))?.[0];
    if (hit) say(`line ${i + 1} only a later outcome's ticket could meet ("${hit}"): put that step and this line on the later outcome`);
  });
  return out;
}

// The tracker states the engine runs with Linear's default map (adapters/tracker/linear.mjs): Todo and In Progress. Backlog, Triage
// and a state given by no name park a ticket, where it never starts.
const RUN_STATES = ['todo', 'inprogress'];

// The rules a new ticket under an outcome meets when it is saved, as the checks above apply them once it is filed: one repo: label,
// a start state the engine runs, and a title that ties it to one Done-when line. save: the tracker tool's input ({ id, parentId,
// title, state, labels }); lines: the outcome's Done-when lines ({ line, key }), null when they could not be read (no line rule then).
// An edit (an id) and an outcome of its own are not checked. A new ticket under no outcome is refused: no work stream holds it,
// so it never runs (live, 2026-12-18). Each problem is { field, text }.
// The links a save writes, as [waiter, blocker] (this ticket is `self`): save_issue's blockedBy and blocks, and the relationships
// (CreateIssue) or issueRelations (UpdateIssue) entries isBlockedBy and isBlocking.
export function saveLinks(save, self) {
  const ids = v => (Array.isArray(v) ? v : []).map(x => String(x?.id ?? x)).filter(Boolean);
  const rel = [...(save?.relationships ?? []), ...(save?.issueRelations ?? [])];
  return [...ids(save?.blockedBy).map(b => [self, b]), ...ids(save?.blocks).map(w => [w, self]),
    ...rel.filter(r => r?.isBlockedBy).map(r => [self, String(r.isBlockedBy)]), ...rel.filter(r => r?.isBlocking).map(r => [String(r.isBlocking), self])];
}

// A link the save writes between tickets of two outcomes, refused with the outcome link to use. tickets: the engine's rows of each
// end and the tickets above them; a link to a ticket the engine does not know is not judged.
export function linkProblems(save, tickets = []) {
  const self = save?.id ?? save?.issue?.id ?? '\0new', parent = save?.parentId ?? save?.parent?.id;
  const known = tickets.filter(t => t.id !== self), mine = tickets.find(t => t.id === self);
  const all = [...known, { ...mine, id: self, title: save?.title ?? mine?.title, parent: parent ?? mine?.parent ?? null }];
  return saveLinks(save, self).flatMap(([w, b]) => {
    const link = crossingOf(all, w, b);
    return link ? [{ field: 'link', text: crossingText(w, b, link).replaceAll('\0new', 'this ticket') }] : [];
  });
}

export function saveProblems(save, lines = null, tickets = null) {
  const links = tickets ? linkProblems(save, tickets) : [];
  if (!save || save.id || save.issue || /^\s*parent:/i.test(save.title ?? '')) return links;
  const parent = save.parentId ?? save.parent?.id;
  if (!parent) return [{ field: 'outcome', text: 'no parent: a ticket under no outcome is in no work stream and never runs: give the outcome as its parent' }];
  const out = [];
  const repos = labelsOf({ labels: (save.labels ?? []).map(l => String(l?.name ?? l)) });
  if (repos.length !== 1) out.push({ field: 'repository', text: `needs one repo: label, has ${repos.length}` });
  if (!RUN_STATES.includes(statusKey(save.state?.type === 'unstarted' || save.state?.type === 'started' ? 'Todo' : save.state))) out.push({ field: 'state', text: `${save.state ? `"${save.state}" is` : 'no state given is'} a state the engine never runs: give state "Todo"` });
  const tie = tieOf(save.title, lines ?? []);
  if (tie.flag) out.push({ field: 'line', text: `the title ${{ none: 'names no', unknown: 'names an unknown', several: 'names more than one' }[tie.flag]} Done-when line key of ${parent}: end it with one of ${lines.filter(l => l.key).map(l => `[${l.key}]`).join(', ')}` });
  return [...out, ...links];
}

const engine = () => JSON.parse(readFileSync(join(homedir(), '.outcome-factory/engine.json'), 'utf8'));

// The hook: a save that misses a field exits 2 with each field on stderr, which Claude Code shows the session in place of the save.
// The outcome's lines come from the engine; with no engine to read, the other rules still apply.
async function checkSave() {
  const { tool_name: tool, tool_input: save } = JSON.parse(readFileSync(0, 'utf8') || '{}');
  if (!/(save_issue|create_issue|CreateIssue|update_issue|UpdateIssue)$/.test(tool ?? '')) return;
  let lines = null, tickets = null;
  const parent = save?.parentId ?? save?.parent?.id;
  try {
    const { url, token } = engine();
    const read = async id => {
      const r = await fetch(new URL(`/api/tickets/${encodeURIComponent(id)}`, url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      return r.ok ? r.json() : null;
    };
    if (parent) { const p = await read(parent); if (p) lines = doneWhenDetail(p.body).map((l, i) => ({ ...l, line: i + 1 })); }
    // Each end of a link the save writes, and the tickets above it, for the crossing rule.
    const ends = saveLinks(save, save?.id ?? save?.issue?.id ?? null).flat().filter(Boolean);
    if (ends.length) {
      tickets = [];
      for (let q = [...ends, parent].filter(Boolean), n = 0; q.length && n < 40; n++) {
        const id = q.shift();
        if (tickets.some(t => t.id === id)) continue;
        const t = await read(id);
        if (t) { tickets.push(t); if (t.parent) q.push(t.parent); }
      }
    }
  } catch { /* no engine: no line or link rule */ }
  const found = saveProblems(save, lines, tickets);
  if (!found.length) return;
  console.error(`Not saved: this ticket misses what the engine needs to run it (docs/filing.md).\n${found.map(p => `${p.field}: ${p.text}`).join('\n')}`);
  process.exitCode = 2;
}

async function main(ids) {
  if (ids[0] === '--save') return checkSave();
  if (ids[0] === '--draft') {
    if (!ids[1]) throw new Error('give a draft file, or - for stdin');
    const text = readFileSync(ids[1] === '-' ? 0 : ids[1], 'utf8');
    // A draft that names a repository is checked against the engine and the tracker as they are now; one that cannot be read fails.
    let live = null;
    if (draftRepos(text).length) {
      try {
        const { url, token } = engine(), team = draftTeam(text);
        const r = await fetch(new URL(`/api/filing${team ? `?team=${encodeURIComponent(team)}` : ''}`, url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error(`the engine answered ${r.status}`);
        live = await r.json();
      } catch (e) {
        console.log(`draft: labels, repository keys and work streams not checked (${e.message}): start or update the engine and run the check again`);
        process.exitCode = 1;
        return;
      }
    }
    const found = draftProblems(text, live);
    console.log(found.length ? found.join('\n') : 'draft: ok');
    if (found.length) process.exitCode = 1;
    return;
  }
  if (!ids.length) throw new Error('give at least one outcome id, --draft <file> or --board');
  const { url, token } = engine();
  const get = async path => {
    const r = await fetch(new URL(path, url), { headers: { authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`${path}: ${r.status} (a new ticket can take a few seconds to be read)`);
    return r.json();
  };
  let bad = 0;
  if (ids[0] === '--board') {
    const all = [];
    for (let page; page?.length !== 0; all.push(...page)) page = await get(`/api/tickets?limit=100&offset=${all.length}`);
    const open = all.filter(t => OPEN.includes(t.intent));
    const heads = open.filter(t => /^\s*parent:/i.test(t.title) && all.some(k => k.parent === t.id));
    const loose = open.filter(t => !/^\s*parent:/i.test(t.title) && t.kind !== 'gate' && !heads.some(h => h.id === t.parent));
    const found = [];
    for (const t of loose) found.push(...looseFaults(await get(`/api/tickets/${t.id}`)).map(f => `${f.ticket}: ${f.text}`));
    ids = heads.map(h => h.id);
    bad += found.length;
    if (found.length) console.log(found.join('\n'));
  }
  // The rules are the engine's (src/filing-check.mjs): this prints what GET /api/filing/check/:outcome returns.
  for (const id of ids) {
    const { faults, notes } = await get(`/api/filing/check/${encodeURIComponent(id)}`);
    bad += faults.length;
    for (const n of notes) console.log(`${n.ticket}: note: ${n.text}`);
    console.log(faults.length ? faults.map(f => `${f.ticket}: ${f.text}`).join('\n') : `${id}: ok`);
  }
  if (bad) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.slice(2));
