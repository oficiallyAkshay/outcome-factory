// The filing check: is an outcome fully filed, so the engine runs every line of it with no question? One function holds the
// rules, with no agent. `GET /api/filing/check/:outcome` answers it and `scripts/check-filing.mjs <outcome id>` prints that answer.
// Each fault is data: { ticket, rule, text, line? }. A work stream that is off is no fault: it is a note. Each Done-when line also
// carries the reason nothing of it runs (`lines`), and a failing outcome says "Not fully filed" with the lines at fault.
import { shownOf } from './lanes.mjs';
import { doneWhenDetail, CLOSED_STAGE } from './stage.mjs';
import { crossingAdvice, ringThrough } from './ring.mjs';
import { sourceText } from './proof-typed.mjs';
import { clock } from './time.mjs';
import { isOwnProof } from './line-proof.mjs';

// The ticket the engine files itself for a Done-when line its review found not met (src/steps.mjs): it serves no line of the filing.
export const ENGINE_LINE_TICKET = /^Make this true: /;
const HEAD = /^\s*parent:/i;
const repoLabels = t => (t.labels ?? []).map(String).filter(l => l.startsWith('repo:'));
const linesOf = t => [t.line].flat().flatMap(l => (typeof l === 'string' ? l.split(',') : [l])).map(Number).filter(n => Number.isInteger(n) && n > 0);

// The most words in a Done-when line's title. The title is the proof in words, the claim plus its target ("Blocks nothing wrong on 100
// real pushes"), so it needs room for both. The filing check and a review's plan (src/filing.mjs) read this one limit.
export const LINE_WORDS = 16;

// The title rules of a Done-when line: a title of 2 to LINE_WORDS words with its sentence indented under it.
export function lineTitleFaults(lines) {
  const out = [];
  lines.forEach((l, i) => {
    const words = l.text.split(/\s+/).length, line = i + 1;
    if (words > LINE_WORDS) out.push({ line, text: `line ${line} title is over ${LINE_WORDS} words: "${l.text}"` });
    if (words < 2) out.push({ line, text: `line ${line} title is under 2 words` });
    if (!l.detail) out.push({ line, text: `line ${line} has no description under it` });
  });
  return out;
}

// The role the engine marks every ticket it files by itself with (src/child.mjs fileChild).
export const ENGINE_ROLE = 'engine';
// A ticket the engine filed by itself: its mark, or (filed before the mark) the title of its own line ticket.
export const isEngineTicket = c => (c.roles ?? []).includes(ENGINE_ROLE) || (c.labels ?? []).includes(`role:${ENGINE_ROLE}`) || ENGINE_LINE_TICKET.test(c.title ?? '');

// The Done-when line an engine ticket serves when its path names none: the first line of its outcome not yet met, else line 1.
// An outcome with no lines: null.
export function engineLine(db, outcome) {
  const lines = outcome ? db.lines(outcome) : [];
  return (lines.find(l => l.state !== 'met') ?? lines[0])?.line ?? null;
}

// A session ticket serves its line; an engine ticket never does, so a line only engine tickets serve is not filed. A cancelled
// ticket and a gate serve no line.
const sessionTickets = tickets => tickets.filter(c => c.intent !== 'cancelled' && c.kind !== 'gate' && !isEngineTicket(c));

// A watched line needs no session ticket: the engine already reads its proof, which has a source, and either every other line is met
// or the filing marks the proof watchOnly (no work of ours can make it true). lines: the outcome's lines [{ line, state?, proof? }].
// The reason code of a watched line: a line reason, not an API error code (so it is no `code:` literal for the docs check).
export const WATCHING = 'watching';
// A line's own proof (src/line-proof.mjs) is no watch: it judges the work filed under the line, so the line still needs its tickets.
export function watchedLine(l, lines) {
  if (l.state === 'met' || !l.proof?.source || isOwnProof(l.proof)) return false;
  return l.proof.watchOnly === true || lines.every(o => o.line === l.line || o.state === 'met');
}
// What a watched line reads on the card and in the API: what it waits for, and its next look (src/proof-schedule.mjs nextCheckOf).
export function watchingText(l, next = null) {
  const at = next?.at != null ? clock(next.at, { day: true }) : null;
  const when = at ?? (next?.event ? `when ${next.event} comes` : 'not set yet');
  return `Watching: ${l.proof.measure ?? sourceText(l.proof)}, next look ${when}`;
}

// The numbers of the Done-when lines no session ticket serves. lines: [{ line, state?, proof? }]; a line already met, or watched, needs
// no ticket. The router holds an outcome with any (src/router.mjs holdReason): the engine never writes an outcome's first tickets.
export function unservedLines(lines, tickets) {
  const open = lines.filter(l => l.state !== 'met' && !watchedLine(l, lines));
  if (!open.length) return []; // every line is met or watched: no ticket is read
  const served = new Set();
  for (const c of tickets) if (c.line != null && c.intent !== 'cancelled' && c.kind !== 'gate' && !isEngineTicket(c)) for (const n of linesOf(c)) served.add(n);
  return open.filter(l => !served.has(l.line)).map(l => l.line);
}

// The rules of one ticket under an outcome, read from the ticket alone: it serves one of the outcome's lines, has one repository with a
// key in adapters.repos, and has its own "Done when" list. lines: the outcome's line count (0: not known). repos: the repository keys
// (null: not known). stated: only what the ticket states is judged (a line it names, a repository it names), which is how fileChild
// (src/child.mjs) runs them on every ticket the engine files.
export function ticketFaults(c, { repos = null, lines = 0, stated = false } = {}) {
  const out = [], fault = (rule, text) => out.push({ ticket: c.id, rule, text });
  const served = linesOf(c), repo = c.labels ? repoLabels(c).map(l => l.slice('repo:'.length)) : [c.repo].filter(Boolean);
  if (served.length !== 1 && !(stated && !served.length)) fault('serves', `must serve one line, serves ${served.length}`);
  else if (served.length === 1 && lines && served[0] > lines) fault('serves', `serves line ${served[0]}, the outcome has ${lines} line${lines === 1 ? '' : 's'}`);
  if (repo.length !== 1) { if (!stated || repo.length > 1) fault('repository', `needs one repo: label, has ${repo.length}`); }
  else if (repos && !repos.includes(repo[0])) fault('repo-key', `repository ${repo[0]} has no key in adapters.repos of the engine config; known repositories: ${repos.join(', ')}`);
  if (!stated && !doneWhenDetail(c.body).length) fault('done-when', 'no "Done when" list');
  return out;
}

// outcome: the outcome ticket ({ id, title, body }); tickets: its child tickets ({ id, title, body, labels, line, intent, kind }).
// ctx: what the engine reads for them.
//  - streamOf(t): the work stream that runs t ({ id, mode }), or null when it is in none (unplaced, the catch-all, or no lane takes it).
//  - repos: the repository keys of adapters.repos.
//  - labels: the tracker's label names on the team, or null when the tracker keeps none (no label rule then).
//  - team: the team the labels were read for, named in the fault.
//  - beside: the other open outcomes in the outcome's work stream ({ id, title }); each needs a fate in the filing.
//  - childrenOf(id): the tickets under an outcome, for a fold-in.
//  - crossing(waiter, blocker): the outcome link to use in place of a link between tickets of two outcomes, or null (src/ring.mjs crossingOf).
//  - home: the fix outcome (config filing.alarms.under), which never takes an outcome link: a fault with it at an end says so.
//  - waits: the outcomes this one already waits for, so a ticket that names one is told to drop it and not to link again.
//  - board: every ticket of the board ({ id, parent, blockers, stage }), for the waits of the outcome on work outside it.
//  - rows: the outcome's stored lines ({ line, state, proof }), so a watched line (watchedLine) needs no session ticket.
export function checkFiling(outcome, tickets, { streamOf = () => null, repos = [], labels = null, team = null, beside = [], childrenOf = () => [], crossing = () => null, home: fixHome = null, board = [], rows = [], waits = new Set() } = {}) {
  const faults = [], notes = [];
  const fault = (ticket, rule, text, line) => faults.push({ ticket, rule, text, ...(line ? { line } : {}) });
  const off = new Set();
  const stream = t => {
    const s = streamOf(t);
    if (s && s.mode === 'off' && !off.has(s.id)) { off.add(s.id); notes.push({ ticket: t.id, rule: 'stream-off', stream: s.id, text: `work stream ${shownOf(s)} is off: nothing in it starts until it is live again` }); }
    return s;
  };
  const lines = doneWhenDetail(outcome.body);
  if (!HEAD.test(outcome.title ?? '')) fault(outcome.id, 'title', 'title does not start with "Parent:"');
  if (!lines.length) fault(outcome.id, 'done-when', 'no "Done when" list');
  const home = stream(outcome);
  if (!home) fault(outcome.id, 'stream', 'in no work stream');
  for (const f of lineTitleFaults(lines)) fault(outcome.id, 'line-title', f.text, f.line);
  const live = tickets.filter(c => c.intent !== 'cancelled' && c.kind !== 'gate');
  // A link between tickets of two outcomes is a fault: only the link, which goes on the two outcomes (named in the fault).
  // A wait that can never end is a fault: a link of the outcome or a ticket under it that closes a ring of outcomes on the board
  // (src/ring.mjs ringThrough), each ring named once. A wait on open work in a work stream that is off is a note: it ends only when that
  // work stream is live again.
  const byId = new Map([...board, outcome, ...tickets].map(t => [t.id, t])), rings = new Set(), offWaits = new Set();
  // The board as given when it already holds these tickets with the same links, so its kept index serves; else (a draft) one with them on it.
  const onBoard = new Map(board.map(t => [t.id, t])), linksOf = t => JSON.stringify([t.parent ?? null, t.stage ?? null, t.blockers ?? []]);
  const every = [outcome, ...tickets].every(t => onBoard.has(t.id) && linksOf(onBoard.get(t.id)) === linksOf(t)) ? board : Object.freeze([...byId.values()]);
  const topOf = id => { let x = byId.get(id); for (let n = 0; x?.parent && byId.has(x.parent) && n < 50; n++) x = byId.get(x.parent); return x; };
  for (const c of [outcome, ...live]) for (const b of c.blockers ?? []) {
    const link = crossing(c.id, b);
    if (link) fault(c.id, 'crossing', c !== outcome && waits.has(b) ? `waits on ${b}, which its outcome already waits for: the outcome's wait holds this ticket too, so remove ${b} from the ticket's blockers`
      : `waits on ${b}, which sits under another outcome: ${crossingAdvice(link, fixHome)}`);
    const ring = ringThrough(every, c.id, b);
    const key = ring && [...ring.outcomes].sort().join(' ');
    if (ring && !rings.has(key)) { rings.add(key); fault(c.id, 'ring', `waits on ${b}, and ${ringWords(ring.outcomes)}: none of them can ever start until one link is taken off`); }
    const w = byId.get(b), s = w && !CLOSED_STAGE.includes(w.stage) && w.intent !== 'cancelled' ? streamOf(w) : null, o = topOf(b)?.id;
    if (s?.mode === 'off' && o !== outcome.id && !offWaits.has(o)) { offWaits.add(o); notes.push({ ticket: c.id, rule: 'wait-off', stream: s.id, waitsOn: o, text: `waits on ${o}, in work stream ${shownOf(s)}, which is off: the wait ends only when that work stream is live again` }); }
  }
  const session = sessionTickets(tickets);
  const watched = new Set(rows.filter(r => watchedLine(r, rows)).map(r => r.line));
  for (const n of unservedLines(lines.map((l, i) => ({ line: i + 1 })), tickets).filter(n => !watched.has(n))) fault(outcome.id, 'line-ticket', `line ${n} "${lines[n - 1].text}" has no session ticket`, n);
  for (const c of session.filter(c => ['open', 'held'].includes(c.intent ?? 'open') && !HEAD.test(c.title ?? ''))) {
    const own = ticketFaults(c, { repos, lines: lines.length }), repo = repoLabels(c);
    faults.push(...own.filter(f => f.rule !== 'done-when'));
    if (repo.length === 1 && labels && !labels.some(l => l.toLowerCase() === repo[0].toLowerCase())) fault(c.id, 'repo-label', `label ${repo[0]} is missing on team ${team ?? c.team ?? '?'}`);
    // A ticket in a tracker state the engine never runs (Backlog, Triage, an unmapped one) is held: it never starts.
    if (c.intent === 'held') fault(c.id, 'held', `is held${c.unmapped ? ` in "${c.unmapped}"` : ''}, a state the engine never runs: move it to Todo`);
    if (!stream(c)) fault(c.id, 'stream', 'in no work stream: nothing would ever start it');
    faults.push(...own.filter(f => f.rule === 'done-when'));
  }
  fateFaults(outcome, tickets, beside, childrenOf, fault);
  const ok = !faults.length;
  return { outcome: outcome.id, ok, ...(ok ? {} : { text: NOT_FILED, atFault: faultLines(faults, session) }), faults, notes, lines: lineReasons(lines, faults, session, home, streamOf, rows.filter(r => watched.has(r.line))) };
}

export const NOT_FILED = 'Not fully filed';
const ringWords = o => (o.length === 1 ? `${o[0]} waits on itself` : `${o.slice(0, -1).join(', ')} and ${o.at(-1)} wait on each other`);

// The lines a fault sits on: its own line, or each line the faulted ticket serves.
function faultLines(faults, session) {
  const at = new Set();
  for (const f of faults) {
    if (f.line) at.add(f.line);
    for (const n of linesOf(session.find(c => c.id === f.ticket) ?? {})) at.add(n);
  }
  return [...at].sort((a, b) => a - b);
}

// Why nothing of a line runs, or null: `not-filed` (no session ticket serves it), `watching` (a watched line: its proof is read on
// schedule), else `stream-off` with the work stream's id (the outcome's work stream is off, or every open ticket of the line sits in
// one that is off).
function lineReasons(lines, faults, session, home, streamOf, watched) {
  return lines.map((l, i) => {
    const line = i + 1, w = watched.find(r => r.line === line);
    if (w) return { line, reason: { code: WATCHING, text: watchingText(w) } };
    if (faults.some(f => f.rule === 'line-ticket' && f.line === line)) return { line, reason: { code: 'not-filed', text: 'no session ticket serves this line' } };
    const off = home?.mode === 'off' ? home : (() => {
      const ss = session.filter(c => (c.intent ?? 'open') === 'open' && linesOf(c).includes(line)).map(c => streamOf(c));
      return ss.length && ss.every(s => s?.mode === 'off') ? ss[0] : null;
    })();
    return { line, reason: off ? { code: 'stream-off', stream: off.id, text: `work stream ${shownOf(off)} is off: it starts nothing` } : null };
  });
}

// The fate of every other open outcome in the work stream, one row each under an "Other outcomes" heading:
// `- OSS-12: keep`, `- OSS-13: fold in`, `- OSS-14: replace`, `- OSS-15: cancel`, or `- every other: keep` for the rest. A fold-in row
// may also name tickets by id (`- OSS-13: fold in OSS-20, OSS-21`). The check never judges whether two outcomes mean the same thing:
// it refuses only silence (2026-12-20: a filing made a new outcome for work an open one in its stream already held). An id may be a
// Markdown link (`- [OSS-12](https://tracker.example/OSS-12/its-title): keep`): the tracker turns an id into one when the text is
// saved, and the row reads as its link text, never as the address.
export const FATES = ['keep', 'fold in', 'replace', 'cancel'];
const FATE_ROW = /^\s*[-*]\s*(?:\[.\]\s*)?(every other|[A-Za-z][A-Za-z0-9]*-\d+)\s*:\s*(.*)$/i;
const IDS = /\b[A-Za-z][A-Za-z0-9]*-\d+\b/g;
const LINK = /\[([^\]]*)\]\([^)]*\)/g;
export function fatesOf(body) {
  const rows = new Map();
  let inside = false;
  for (const l of String(body ?? '').split('\n')) {
    if (/^\s*#+\s/.test(l)) { inside = /^\s*#+\s*other outcomes\s*$/i.test(l); continue; }
    const m = inside && l.replace(LINK, '$1').match(FATE_ROW);
    if (!m) continue;
    const fate = FATES.find(f => m[2].toLowerCase().replace(/\s+/g, ' ').startsWith(f)) ?? null;
    rows.set(/^every other$/i.test(m[1]) ? '*' : m[1].toUpperCase(), { fate, tickets: fate ? (m[2].slice(fate.length).match(IDS) ?? []).map(i => i.toUpperCase()) : [] });
  }
  return rows;
}

export function fateFaults(outcome, tickets, beside, childrenOf, fault, { draft = false } = {}) {
  const rows = fatesOf(outcome.body);
  for (const [id, r] of rows) if (!r.fate) fault(outcome.id, 'fate', `${id === '*' ? 'every other' : id}: no fate (one of ${FATES.join(', ')})`);
  const onLine = new Set(tickets.filter(c => linesOf(c).length).map(c => c.id.toUpperCase()));
  const folded = new Set();
  const fold = (id, r) => {
    if (draft) return; // a draft has no tickets yet: its fold-ins are judged once it is filed
    for (const k of [...childrenOf(id).filter(c => c.intent !== 'cancelled' && c.kind !== 'gate').map(c => c.id), ...r.tickets]) {
      if (onLine.has(k.toUpperCase()) || folded.has(k)) continue;
      folded.add(k);
      fault(outcome.id, 'fold-in', `${k}, folded in from ${id}, is not under this outcome on a line`);
    }
  };
  for (const [id, r] of rows) if (id !== '*' && r.fate === 'fold in') fold(id, r);
  for (const o of beside) {
    const r = rows.get(o.id.toUpperCase()) ?? rows.get('*');
    if (!r) { fault(outcome.id, 'fate', `${o.id} "${o.title ?? ''}" is open in this work stream and has no fate: keep, fold in, replace or cancel`); continue; }
    if (!rows.has(o.id.toUpperCase()) && r.fate === 'fold in') fold(o.id, { tickets: [] });
    if (r.fate === 'replace' || r.fate === 'cancel') fault(outcome.id, 'fate-close', `${o.id} is to ${r.fate === 'replace' ? 'be replaced' : 'be cancelled'} by this filing but is still open: close it`);
  }
}

// A work ticket outside any checked outcome still needs a repository the engine runs: with none it waits as a question.
export function looseFaults(t) {
  if (t.job === 'review' || t.kind === 'gate') return [];
  if (repoLabels(t).length !== 1) return [{ ticket: t.id, rule: 'repository', text: `needs one repo: label, has ${repoLabels(t).length}` }];
  if (!t.job) return [{ ticket: t.id, rule: 'repo-key', text: 'the engine will not run it: is the repository in the config?' }];
  return [];
}

// A Done-when line that owes filing: it says the ticket files tickets once a ruling is in. A build that ends done on such a ticket
// gives a filing plan or has a filing receipt (src/end-checks.mjs filingOwed); a done result that only says the tickets come later
// leaves the goal's lines with no ticket (live, 2026-12-24: a goal waited with two lines no ticket served).
const OWES_FILING = /\bfil(?:e|es|ed|ing)\b[^.\n]{0,80}\btickets?\b/i;
// A line that says no ticket is filed, or that has no ruling, yes or approval in it, owes nothing (an alarm-fix ticket says "files no other ticket").
const NOT_OWED = /\b(?:files?|filing|filed)\s+(?:no|nothing|not)\b|\bnever\s+files?\b|\btests?\b/i;
// A line that names a test is about what the code does, not a promise to file (live, 2026-12-25: two code tickets failed 15 times).
const AFTER_RULING = /\b(?:ruling|rules?|ruled|yes|approv\w*|answer\w*|decision|decides?|picks?)\b/i;
export const owesFiling = ticket => doneWhenDetail(ticket?.body).some(l => { const t = `${l.text} ${l.detail ?? ''}`; return OWES_FILING.test(t) && !NOT_OWED.test(t) && AFTER_RULING.test(t); });

// Is filing this ticket's own job? One of its Done-when lines (its text, when it has none) says that this ticket files tickets or an
// outcome, with or without a ruling first. Only such a build may give a filing plan (src/end-checks.mjs filePlan): every other gap is the
// review's to file. A line counts in one of four shapes: an order (file one ticket for each gap), the ticket as the one that files, the work
// named as filed (the fixes are filed as tickets), or a ticket that each thing has (each fault has its own ticket). The noun "file" is none
// of them, and neither is a line on what the product or a test does (a test files a ticket).
const CLAUSE = String.raw`(?:^|[.;:,]\s*|\b(?:and|then)\s+)(?:(?:and|then)\s+)*`, WORK = '(?:tickets?|outcomes?)';
const ONE = '(?:one|two|an?|the|each|every|all|any|its|their|new|separate|fix|follow-up)';
const FILES_WORK = [
  new RegExp(String.raw`${CLAUSE}file\s+(?:${WORK}|(?:${ONE}|them|what|findings?|gaps?|faults?|fixes|\d+)\b[^.\n]{0,80}?(?<!\bon (?:the|this|its) )\b${WORK})\b`, 'i'),
  new RegExp(String.raw`${CLAUSE}(?:open|create|write)\s+(?:${ONE}\s+){0,3}(?:[\w-]+\s+)?${WORK}\s+(?:for|per|under|on the board)\b`, 'i'),
  new RegExp(String.raw`\b(?:it|(?:this|the) (?:ticket|build|audit|session))\s+(?:files|opens|creates)\s[^.\n]{0,80}?\b${WORK}\b`, 'i'),
];
const FILED_WORK = [
  /\b(?:tickets?|outcomes?|findings?|gaps?|faults?|fix(?:es)?|follow-ups?)\b[^.\n]{0,60}?\b(?:is|are)\s+(?:all\s+|each\s+)?(?:filed|created on the board|on the board)\b/i,
  /\b(?:tickets?|outcomes?|findings?|gaps?|faults?|fix(?:es)?|follow-ups?)\b[^.\n]{0,60}?(?<!\b(?:is|was|were) )\bfiled(?=\s*(?:$|[.,;]|(?:as|under|per|on the board|for (?:each|every))\b))/i,
  /\b(?:each|every|all)\b[^.\n]{0,60}?\b(?:has|have|gets?)\s+(?:its|their|an?)\s+own\s+(?:[\w-]+\s+)?tickets?\b/i,
  /\b(?:a|one) (?:[\w-]+ )?ticket exists for (?:each|every)\b/i,
];
const PRODUCT = /^\W*(?:an?|the|each|live:?)\s+(?:[\w-]+\s+)?tests?\b|\bthe engine\b|,\s*with an? test\b/i; // a line on what is built, not on what this ticket files
const saysFiles = t => !NOT_OWED.test(t) && !PRODUCT.test(t) && [...FILES_WORK, ...FILED_WORK].some(re => re.test(t));
export const filesTickets = ticket => {
  if (owesFiling(ticket)) return true;
  const lines = doneWhenDetail(ticket?.body);
  if (lines.length) return lines.some(l => [l.text, l.detail].some(t => t && saysFiles(t)));
  return String(ticket?.body ?? '').split('\n').some(t => { const l = t.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''); return !NOT_OWED.test(l) && FILES_WORK.some(re => re.test(l)); });
};

// A line whose text says no ticket builds it is left out of the unserved list.
const NO_TICKET = /\bno tickets? (?:builds?|serves?|is filed)\b/i;

// The open goals whose lines no open or done ticket serves, each with its lines: [{ goal, lines: [{ line, text }] }]. A goal with
// an open question (a ruling still out) is left out: it waits on the owner, not on filing. `open` tests a ticket as an open goal.
export function unservedGoals(db, opts) {
  const out = [];
  for (const t of db.tickets?.() ?? []) { const g = unservedGoalOf(db, t, opts); if (g) out.push(g); }
  return out;
}
function unservedGoalOf(db, t, { open, asked = () => false }) {
  if (!open(t) || asked(t.id)) return null;
  const rows = doneWhenDetail(t.body), lines = db.lines(t.id);
  const missing = unservedLines(lines, db.children(t.id)).map(n => ({ line: n, text: rows[n - 1]?.text ?? '', detail: rows[n - 1]?.detail ?? '' }))
    .filter(l => !NO_TICKET.test(`${l.text} ${l.detail}`)).map(({ line, text }) => ({ line, text }));
  return missing.length ? { goal: t.id, lines: missing } : null;
}
// The same read in short stretches: `turn` is awaited after each stretch of tickets, so a save waits for one stretch and not the board
// (6,400 tickets held a save for about 1.5 s on a slow machine, 2026-12-29).
export async function unservedGoalsInTurns(db, opts, turn, stretchMs = 40) {
  const out = [];
  let from = performance.now();
  for (const t of db.tickets?.() ?? []) {
    const g = unservedGoalOf(db, t, opts); if (g) out.push(g);
    if (performance.now() - from >= stretchMs) { await turn(); from = performance.now(); }
  }
  return out;
}

// One alarm for each such goal, named once with its lines; it clears when the lines are served.
// A generator: it stops after each alarm it writes, so the engine can let a save run between two writes (unservedPass drains it).
export function* unservedWrites(db, opts) {
  const now = opts.goals ?? unservedGoals(db, opts), keys = new Set();
  for (const g of now) {
    const key = `unserved:${g.goal}`;
    keys.add(key);
    const text = `${g.goal}: ${g.lines.length === 1 ? 'a line has' : 'lines have'} no ticket: ${g.lines.map(l => `line ${l.line} (${l.text.slice(0, 80)})`).join('; ')}. Nothing will serve ${g.lines.length === 1 ? 'it' : 'them'} until tickets are filed.`;
    if (db.alarms().find(a => a.key === key)?.text !== text) { db.alarm({ key, ticket: g.goal, text }); yield; }
  }
  for (const a of db.alarms()) if (a.key.startsWith('unserved:') && !keys.has(a.key)) { db.clearAlarm(a.key); yield; }
  clearFilingOwed(db);
  return now;
}
export function unservedPass(db, opts) {
  const it = unservedWrites(db, opts);
  for (let r = it.next(); ; r = it.next()) if (r.done) return r.value;
}

// The filing-owed alarm (src/end-checks.mjs filingOwed) is raised once and nothing cleared it: one raised before the owed rule was
// narrowed stood for good. It clears when its ticket owes no filing by the rule now, or when its goal has no line left unserved.
export function clearFilingOwed(db) {
  for (const a of db.alarms()) {
    if (!a.key.startsWith('filing-owed:')) continue;
    const t = db.ticket(a.key.slice('filing-owed:'.length));
    const goal = t?.parent ? db.ticket(t.parent) : null;
    if (!t || !owesFiling(t) || (goal && !unservedLines(db.lines(goal.id), db.children(goal.id)).length)) db.clearAlarm(a.key);
  }
}
