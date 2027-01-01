// A new Done-when line's own proof (owner, "one loop": every line is its tickets plus exactly one proof, and that proof is its only judge).
// A line written with no proof gets a judged-text proof built from its own words when it is first written (src/db.mjs readLines, the
// one writer of lines): an agent reads whether the finished work delivered the line, once the line's tickets are done.
//   - Only a NEW line gets one: a line the outcome never had, by key or title. A line already stored with no proof (old data) never gets
//     one, also not when the same lines are read again or reworded; another part holds those until the owner files them again.
//   - Its evidence is the board's own record of the line (LINE_QUERY): the tickets under it, whether each is done, and the pull
//     requests merged for them. Code reads and fingerprints it (src/proof-print.mjs), so a read starts when that record changed, never
//     on a once-a-day clock.
//   - Its trigger is "ticket done": while a ticket under the line is open the proof is locked (src/proof-typed.mjs locksReads), and the
//     scheduler reads it at once when the last one is done. A miss goes to the why step, which files work under the line.
import { ticketsUnder } from './proof-look.mjs';

// The board-query of a line's own proof: `line-work:<outcome>:<line key, or its title>`.
export const LINE_QUERY = 'line-work:';
const titleOf = t => String(t ?? '').split('\n')[0].replace(/\s*\\?\[[a-z0-9][a-z0-9-]*\\?\]\s*$/, '').trim();
const refOf = l => l.key ?? titleOf(l.text);
export const lineQuery = (outcome, l) => `${LINE_QUERY}${outcome}:${refOf(l)}`;

// The proof a new line gets from its own words. It asks more than the title, so src/proof-write.mjs titleOnlyQuestion passes it.
export function ownProof(outcome, l) {
  const title = titleOf(l.text), detail = String(l.detail ?? '').trim();
  return {
    target: 'yes', window: null, trigger: { type: 'event', event: 'ticket-done' },
    source: {
      type: 'judged-text',
      text: [title, detail].filter(Boolean).join('\n').slice(0, 2000),
      question: `Does the finished work under this line deliver what it asks for ("${title}"), as the merged pull requests and done tickets show?`,
      evidence: [{ type: 'board-query', query: lineQuery(outcome, l), select: 'count:tickets' }],
    },
    readOn: 'anywhere',
    measure: 'whether the finished work delivers this line',
  };
}

// Whether a proof is a line's own proof, made here: its only evidence is the board's record of the line.
export const isOwnProof = p => p?.source?.type === 'judged-text' && p.source.evidence?.length === 1 && String(p.source.evidence[0]?.query ?? '').startsWith(LINE_QUERY);
// Whether line `l` holds a proof a writer gave: its own proof stands in until one comes, so a writer that skips a line with a proof writes over it.
export const givenProof = l => !!l?.proof && !isOwnProof(l.proof);

// What the board shows of a line, as JSON for the fingerprint and the reader: each ticket under it, its stage, whether it is done, and
// the pull requests merged for it. Keys that move on each read (ids, times, links) are never in it. Throws for a query it cannot read.
export function readLineWork(db, query) {
  const rest = String(query ?? '');
  if (!rest.startsWith(LINE_QUERY)) throw new Error(`the board reader reads only "${LINE_QUERY}<outcome>:<line>" queries`);
  const body = rest.slice(LINE_QUERY.length), cut = body.indexOf(':');
  const outcome = cut > 0 ? body.slice(0, cut) : '', ref = cut > 0 ? body.slice(cut + 1) : '';
  const l = db.lines(outcome).find(x => x.key === ref) ?? db.lines(outcome).find(x => titleOf(x.text).toLowerCase() === ref.toLowerCase());
  if (!l) throw new Error(`${outcome || 'the outcome'} has no Done-when line "${ref}"`);
  const under = ticketsUnder(db, outcome, l.line).filter(t => t.kind !== 'gate');
  const merged = new Map(under.map(t => [t.id, []]));
  for (const e of db.eventsOf(under.map(t => t.id), -Infinity)) if (e.type === 'pr.merged' && e.source !== 'engine') merged.get(e.ticket)?.push({ repo: e.payload?.repo ?? null, number: e.payload?.number ?? null });
  const tickets = under.map(t => ({ ticket: t.id, title: t.title ?? '', stage: t.stage ?? null, done: t.stage === 'done' || t.intent === 'closed', merged: merged.get(t.id) }))
    .sort((a, b) => a.ticket.localeCompare(b.ticket));
  return JSON.stringify({ line: titleOf(l.text), tickets });
}

// Which of the lines one write stores are new, so they get their own proof. `old`: the outcome's stored lines before the write;
// `next`: the rows it writes, each with `was` (the stored line it matched, or none); `seen`: the titles and keys the outcome ever had
// (null before the first write under this rule); `ticket`: the ticket the lines are on, as stored. Returns { fresh (line numbers), seen (the new list) }.
export const FRESH_MS = 24 * 3_600_000;
const marks = l => [...(l.key ? [`k:${l.key}`] : []), `t:${titleOf(l.text).toLowerCase()}`];
export function newLines({ old, next, seen, ticket, now }) {
  const all = new Set(seen ?? []);
  // First write under this rule: the lines already stored are old. An outcome made before it (a store that reads an old tracker
  // outcome for the first time) has only old lines.
  const first = seen == null, oldOutcome = first && !old.length && ticket?.created != null && now - ticket.created > FRESH_MS;
  if (first) for (const l of old) marks(l).forEach(m => all.add(m));
  // A stored line with no proof that this write drops may come back reworded as a new one: nothing in this write gets a proof.
  const dropped = old.filter(o => !next.some(n => n.was === o));
  // Only an open outcome's lines: a build ticket's own Done-when list is its filer's, never a line the engine judges.
  const outcome = !!ticket && ticket.kind !== 'gate' && (!ticket.parent || ticket.job === 'review');
  const guard = !outcome || oldOutcome || dropped.some(o => !o.proof && !o.removed) || ticket.intent !== 'open' || ticket.stage === 'done';
  const fresh = guard ? [] : next.filter(n => !n.was && !n.proof && !n.removed && !marks(n).some(m => all.has(m))).map(n => n.line);
  for (const n of next) marks(n).forEach(m => all.add(m));
  return { fresh, seen: [...all] };
}
