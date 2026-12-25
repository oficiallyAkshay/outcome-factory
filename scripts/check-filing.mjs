// Checks filed outcomes against docs/filing.md, as the running engine reads them: node scripts/check-filing.mjs <id>...
// Draft mode checks an unfiled outcome's text, from a file or stdin (-): node scripts/check-filing.mjs --draft <file>. Its typed
// proofs (a ```proofs block) meet the one proof writer's rule. A draft that
// names a repo: label is also checked against the running engine: the team's labels, adapters.repos and the work streams.
// Board mode checks every open outcome that has a Done-when list, and every open work ticket outside one: node scripts/check-filing.mjs --board
// A session files new work only through `outcome-factory file <plan file>`; src/filing-hook.mjs refuses a direct tracker write.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { doneWhenDetail } from '../src/stage.mjs';
import { coverFaults } from '../src/proof-write.mjs';
import { lineTitleFaults, looseFaults, fateFaults } from '../src/filing-check.mjs';
import { crossingOf, crossingText } from '../src/ring.mjs';

const OPEN = ['open', 'held'];
const lineProblems = (lines, say) => lineTitleFaults(lines).forEach(f => say(f.text));

// A line only a later outcome's ticket could meet: it names another ticket by its id, or waits for another outcome. Its step belongs
// on that later outcome, with the line: filed here, the two outcomes would wait on each other (2026-12-19).
// A ticket id: a team key and a number. A standard's number (UTF-8, SHA-256, ISO-8601, RFC-1234) is no ticket.
const TICKET_ID = /\b(?!(?:UTF|SHA|ISO|RFC|ES|MD|CVE|TLS|HTTP)-)[A-Z][A-Z0-9]{1,9}-\d+\b/;
const LATER = /\b(?:another|a later|the later|other|a second|the next) outcome\b|\b(?:once|after|until|when)\b.{0,60}\boutcomes?\b.{0,40}\b(?:ships?|lands?|merges?|is (?:built|done|live|shipped|merged)|delivers?)\b/i;

// The repo: labels a draft names, and its team from a `Team: <key>` row (none: the tracker's first team).
export const draftRepos = text => [...new Set([...String(text ?? '').matchAll(/\brepo:([a-z0-9][\w.-]*[a-z0-9]|[a-z0-9])/gi)].map(m => m[1]))];
export const draftTeam = text => /^[ \t]*(?:[-*][ \t]+)?Team:[ \t]*([A-Za-z0-9]+)[ \t]*$/m.exec(String(text ?? ''))?.[1];
// A draft's typed proofs: one fenced block "```proofs" holding the JSON list [{ "line": <its 1-based number>, "proof": {...} }], the
// same records the ticket door takes in outcome.proofs. { proofs, rest: the text without the block, fault }.
const PROOFS_BLOCK = /^```proofs[ \t]*\n([\s\S]*?)^```[ \t]*$/m;
export function draftProofs(text) {
  const m = PROOFS_BLOCK.exec(String(text ?? ''));
  if (!m) return { proofs: undefined, rest: String(text ?? '') };
  const rest = String(text).replace(m[0], '');
  try { return { proofs: JSON.parse(m[1]), rest }; } catch (e) { return { proofs: undefined, rest, fault: `the proofs block is not JSON: ${e.message}` }; }
}

// A draft's reasons: a fenced block "```reasons" holding [{ "line": <its 1-based number>, "reason": "<why merged code alone shows it>" }].
const REASONS_BLOCK = /^```reasons[ \t]*\n([\s\S]*?)^```[ \t]*$/m;
export function draftReasons(text) {
  const m = REASONS_BLOCK.exec(String(text ?? ''));
  if (!m) return { reasons: undefined, rest: String(text ?? '') };
  const rest = String(text).replace(m[0], '');
  try { return { reasons: JSON.parse(m[1]), rest }; } catch (e) { return { reasons: undefined, rest, fault: `the reasons block is not JSON: ${e.message}` }; }
}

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
  // A proof is a typed record (src/proof-typed.mjs), checked by the one proof writer's rule (src/proof-write.mjs proofsFaults), with
  // the machines GET /api/filing gives.
  const { proofs, rest, fault } = draftProofs(text);
  const { reasons, rest: bare, fault: reasonFault } = draftReasons(rest);
  text = bare;
  if (fault) say(fault);
  if (reasonFault) say(reasonFault);
  const rowed = doneWhenDetail(text, { rows: true });
  // Each line has a proof or a reason, the same rule the filing door reads (src/proof-write.mjs coverFaults).
  for (const f of coverFaults(proofs, reasons, rowed.map((r, i) => ({ line: i + 1, text: r.text })), { machines: live?.machines })) say(f);
  // The fates: the live check's own rule (src/filing-check.mjs fateFaults) on the open outcomes of the draft's work streams.
  if (live?.open) {
    const repos = draftRepos(text), mine = new Set(live.streams.filter(s => repos.some(r => s.values.includes(r))).map(s => s.id));
    fateFaults({ id: 'draft', body: text }, [], live.open.filter(o => mine.has(o.stream)), () => [], (_t, _r, what) => say(`fate: ${what}`), { draft: true });
  }
  const lines = doneWhenDetail(text);
  if (!lines.length) say('no "Done when" list');
  lineProblems(lines, say);
  lines.forEach((l, i) => {
    const said = (rowed[i]?.rows ?? '').split('\n').filter(r => !/^(?:[-*][ \t]+)?After:/i.test(r)).join(' ');
    const t = `${l.text} ${said}`, hit = (t.match(TICKET_ID) ?? t.match(LATER))?.[0];
    if (hit) say(`line ${i + 1} only a later outcome's ticket could meet ("${hit}"): put that step and this line on the later outcome`);
  });
  return out;
}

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

// The link rule a tracker save meets (src/filing-hook.mjs). A new outcome or ticket never reaches it: the hook refuses that write
// and names the ticket door, which checks the whole plan. tickets: the engine's rows of each end and the tickets above them.
export const saveProblems = (save, lines = null, tickets = null) => (tickets ? linkProblems(save, tickets) : []);

const engine = () => JSON.parse(readFileSync(join(homedir(), '.outcome-factory/engine.json'), 'utf8'));

// The problems of a tracker save's links, read from the running engine; none when there is no engine to read.
export async function linkCheck(save) {
  let tickets = null;
  const parent = save?.parentId ?? save?.parent?.id;
  try {
    const { url, token } = engine();
    const read = async id => {
      const r = await fetch(new URL(`/api/tickets/${encodeURIComponent(id)}`, url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      return r.ok ? r.json() : null;
    };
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
  } catch { /* no engine: no link rule */ }
  return saveProblems(save, null, tickets);
}

async function main(ids) {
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
