// The owner's answer that settled a met line, so a reader can show what he chose: { ticket, round, at }. The question and its
// options are in that ticket's entries.
//   - A line that names its answer (`settled`: waived, with a ticket and a round) gives that one.
//   - Else a proof whose target is "yes" and whose trigger is a done ticket: his newest answer on a done ticket under the line,
//     never one the engine decided for him.
// A line that is not met, or that no answer of his settled, has none.
import { ticketsUnder } from './proof-look.mjs';
import { lastOwnAnswer } from './proof-remove.mjs';
import { fromOwner } from './inputs.mjs';

const settledBy = l => (l.settled?.kind === 'waived' && l.settled.ticket && l.settled.round != null ? l.settled : null);
const asksHim = l => l.proof?.target === 'yes' && l.proof.trigger?.event === 'ticket-done';
export const pickKey = (outcome, line) => `${outcome}\n${line}`;

// The picks of `lines` (a Map of outcome to its lines) by pickKey. `reads` gives the tickets (the store or the list's reader); the
// answers of every ticket asked about are one query of `db`, however many lines there are.
export function picksOf(db, reads, lines) {
  const found = [];
  for (const [outcome, list] of lines) for (const l of list) {
    if (l.state !== 'met') continue;
    const settled = settledBy(l);
    if (settled) found.push({ outcome, l, settled, tickets: [settled.ticket] });
    else if (asksHim(l)) found.push({ outcome, l, tickets: ticketsUnder(reads, outcome, l.line).filter(t => t.stage === 'done' && t.intent !== 'cancelled').map(t => t.id) });
  }
  const ids = [...new Set(found.flatMap(x => x.tickets))], said = new Map();
  if (ids.length) for (const r of db.raw.prepare(`SELECT ticket, kind, round, body, at FROM entries WHERE kind IN ('answer','decision') AND ticket IN (SELECT value FROM json_each(?)) ORDER BY at, rowid`).all(JSON.stringify(ids))) {
    const of = said.get(r.ticket) ?? said.set(r.ticket, { answer: [], decision: [] }).get(r.ticket);
    of[r.kind].push({ ...r, body: JSON.parse(r.body) });
  }
  const out = new Map();
  for (const { outcome, l, settled, tickets } of found) {
    let pick = null;
    if (settled) {
      const answer = said.get(settled.ticket)?.answer.filter(a => a.round === settled.round && fromOwner(a)).at(-1);
      pick = { ticket: settled.ticket, round: settled.round, at: answer?.at ?? settled.at ?? l.at ?? null };
    } else for (const ticket of tickets) {
      const of = said.get(ticket), a = of && lastOwnAnswer(of.answer, of.decision);
      if (a && (!pick || a.at > pick.at)) pick = { ticket, round: a.round, at: a.at };
    }
    if (pick) out.set(pickKey(outcome, l.line), pick);
  }
  return out;
}
