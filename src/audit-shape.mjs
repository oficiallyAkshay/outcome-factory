// The one shape of every audit round and audit ticket, written once. The audit and review templates, the runbook and the tickets of a
// schedule carry AUDIT_SHAPE word for word (tests/audit-shape.test.mjs). `proof shape` reads the open tickets under a parent
// "<name> is audited on a schedule" and flags the exact words of OLD_SHAPE below, so two reads of one board give one count.
import { reviewYes } from './roles.mjs';

export const AUDIT_SHAPE = 'Audit shape: find faults, rank them, and file the fixes grouped by root cause, with a typed proof on every Done-when line. The owner gets no pick of findings. Ask the owner only about money, client data or secrets, a new name or look, a release, or a step only he can do.';
export const SCHEDULE_PARENT = /\bis audited on a schedule\b/i;

// The words of the old shape (the owner picks the findings). Each is one regular expression; a "no" before it (as in "no owner pick") clears it.
export const OLD_SHAPE = Object.freeze([
  { key: 'owner-picks', re: /(?<!\bno )\bowner(?:'s)? picks?\b/i },
  { key: 'his-pick', re: /(?<!\bno )\bhis picks?\b/i },
  { key: 'picks-which', re: /\bpicks? (?:which|what)\b/i },
  { key: 'one-pick-each', re: /\bone pick (?:for )?each\b|\bpick for each finding\b/i },
  { key: 'findings-to-him', re: /\bfindings? (?:comes?|goes?|go) to (?:the owner|him)\b/i },
  { key: 'ask-which', re: /\bask(?:s)? (?:the owner|him) (?:which|to pick|to choose)\b/i },
]);
// The words the new shape needs: a ticket without both says nothing of proofs.
export const NEW_SHAPE = Object.freeze([
  { key: 'no-root-cause', re: /\broot cause\b/i },
  { key: 'no-typed-proof', re: /\btyped proofs?\b/i },
]);

// The faults of one text, by key. Empty = the one shape. Pure.
export function shapeFaults(text) {
  const s = String(text ?? '');
  return [...OLD_SHAPE.filter(w => w.re.test(s)).map(w => w.key), ...NEW_SHAPE.filter(w => !w.re.test(s)).map(w => w.key)];
}

// The text rewritten to the one shape: each sentence with old words is dropped, and the shape is added once. Idempotent. Pure.
export function reshape(text) {
  const kept = String(text ?? '').split('\n').map(line => {
    if (!OLD_SHAPE.some(w => w.re.test(line))) return line;
    const rest = line.split(/(?<=[.!?])\s+/).filter(p => !OLD_SHAPE.some(w => w.re.test(p))).join(' ');
    return /^\s*(?:[-*]\s*(?:\[[ xX]\]\s*)?)?$/.test(rest) ? null : rest;
  }).filter(l => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return kept.includes(AUDIT_SHAPE) ? `${kept}\n` : `${kept}\n\n${AUDIT_SHAPE}\n`;
}

// Is the ticket an audit or a round by its title (never a fix ticket)? The one rule of scheduledAudits and lookJobOf. Pure.
export const auditTitle = t => /\b(?:audit|round)\b/i.test(t?.title ?? '') && !/\bfix(?:es)?\b/i.test(t?.title ?? '');
const open = t => (t.intent ?? 'open') === 'open' || t.intent === 'held';
// The open round and audit tickets under a schedule parent, at any depth: a title with "audit" or "round", never a fix ticket. A ticket
// set to `Owner review: yes`, by its own text or that of a ticket above it, has the owner's pick on purpose and is left out. Pure.
export function scheduledAudits(tickets) {
  const byId = new Map(tickets.map(t => [t.id, t])), under = new Map();
  const root = t => { for (let p = t.parent && byId.get(t.parent), n = 0; p && n < 20; p = p.parent && byId.get(p.parent), n++) { if (reviewYes(p)) return null; if (SCHEDULE_PARENT.test(p.title ?? '')) return p; } return null; };
  for (const t of tickets) { const p = root(t); if (p) under.set(t.id, p.id); }
  return tickets.filter(t => under.has(t.id) && !reviewYes(t) && open(t) && !SCHEDULE_PARENT.test(t.title ?? '') && auditTitle(t));
}

// One line for each ticket with a fault: id, TAB, the keys. The last line is the count alone, so a proof can read it.
export function shapeReport(tickets) {
  const rows = scheduledAudits(tickets).map(t => ({ id: t.id, faults: shapeFaults(`${t.title ?? ''}\n${t.body ?? ''}`) })).filter(r => r.faults.length);
  return { rows, lines: [...rows.map(r => `${r.id}\t${r.faults.join(', ')}`), String(rows.length)] };
}

// Rewrites the text of each flagged ticket (owed to the tracker by the next tick). A title with old words is named, never changed.
export function fixShape(db) {
  const { rows } = shapeReport(db.tickets()), fixed = [], titled = [];
  for (const r of rows) {
    const t = db.ticket(r.id);
    if (OLD_SHAPE.some(w => w.re.test(t.title ?? ''))) titled.push(r.id);
    db.rebody(r.id, reshape(t.body));
    fixed.push(r.id);
  }
  return { fixed, titled };
}
