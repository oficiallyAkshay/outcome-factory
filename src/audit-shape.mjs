// The one shape of every audit round and audit ticket, written once. The audit and review templates, the runbook and the tickets of a
// schedule carry AUDIT_SHAPE word for word (tests/audit-shape.test.mjs). `proof shape` reads the open tickets under a parent
// "<name> is audited on a schedule" and flags the exact words of OLD_SHAPE below, so two reads of one board give one count.
import { reviewYes } from './roles.mjs';

export const AUDIT_SHAPE = 'Audit shape: find faults, rank them, and file the fixes grouped by root cause, with a typed proof on every Done-when line, or a short reason when merged code alone settles it. The owner gets no pick of findings. Ask the owner only about money, client data or secrets, a new name or look, a release, or a step only he can do. A rerun adds to its own earlier fix outcome and never files a second one for the same causes. A rerun names the line each fix serves by its key, and a fix on another line is refused. Before you file, read the open tickets of this repository and those finished since this audit started. Read the substance of each ticket, not only its title. Do not file a finding that a ticket already covers: name that ticket in your result. Group what is left by root cause: one ticket for each root cause, and one ticket for the small leftovers. File once, at the end, into the open fix outcome of this audit when it has one.';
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

// A tracker may escape the brackets (\[key\]) and an earlier pass may have stacked keys, so the findings key may be followed by more keys.
const FINDINGS_KEY = /\\?\[[\w.-]+-findings\\?\](?:\s*\\?\[[\w.-]+\\?\])*\s*$/i;
// Is the ticket an audit or a round by its title (never a fix ticket)? The one rule of scheduledAudits and lookJobOf. Pure.
// A title that ends in a findings line key ("[name-findings]") is a ticket filed from findings: a fix, never an audit.
export const auditTitle = t => /\b(?:audit|round)\b/i.test(t?.title ?? '') && !/\bfix(?:es|ed|ing)?\b/i.test(t?.title ?? '') && !FINDINGS_KEY.test(t?.title ?? '');
// One audit of a design, by its title: it says design, look, UI or the design skill's name (`skill`, the config's designSkill). A round,
// a schedule, a parent and a ticket with a `job:` label are not one: they keep their job. Pure.
export function designAudit(t, skill = null) {
  const title = String(t?.title ?? '');
  if (!auditTitle(t) || /\bround\b|^\s*Parent:/i.test(title) || SCHEDULE_PARENT.test(title) || /^Audit shape:/m.test(t?.body ?? '')) return false;
  if ((t.labels ?? []).some(l => String(l).startsWith('job:'))) return false;
  return /\b(?:design|look|ui)\b/i.test(title) || (!!skill && title.toLowerCase().includes(String(skill).split(':').pop().toLowerCase()));
}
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

// Is this ticket an audit? A scheduled round or audit ticket (scheduledAudits above), a run of the audit runbook, or the audit step of
// the design runbook. Pure.
export const isAudit = (ticket, tickets, runbookId, stepId = null) => runbookId === 'audit' || (runbookId === 'design' && stepId === 'audit') || scheduledAudits(tickets ?? []).some(t => t.id === ticket?.id);

// The words of the first prompt of an audit, so its done result names the two fields the end check reads (auditFaults) the first time.
export const AUDIT_RESULT = 'This ticket is an audit. Your done RESULT line also gives "skill": the path or pinned commit of the copy of the skill you read, and "parts": one entry for each part the ticket text names, { "part", "ran" } with what was run, or { "part", "notRun", "lacks" } with the thing this machine lacks. An audit result without both is sent back. When you read PostHog, also give "posthog": { repo, from, to, complete, gap (only when complete is false), reports, installs, bad, tickets: [{ key, faults, verdict }], fixes: [{ ticket, faults, version, ran, returned }] } (docs/reference/faults.md); a "posthog" object with a missing or wrong field is sent back.\n';

// What a done audit result owes: `skill` (the copy of the skill it read) and `parts` (each part its text names: { part, ran } with what
// was run, or { part, notRun, lacks } with what this machine lacks). A part left out for any reason but a lack, or a missing list or
// skill, is a fault. `needs` are the parts only another machine can run. Pure.
export function auditFaults(out) {
  const faults = [], needs = [], parts = out?.parts;
  if (!String(out?.skill ?? '').trim()) faults.push('"skill": name the copy of the skill you read (its path or pinned commit); an audit with no copy of its skill is not done');
  if (!Array.isArray(parts) || !parts.length) faults.push('"parts": list each part the ticket text names, one { "part", "ran" } with what was run, or { "part", "notRun", "lacks" } with the thing this machine lacks');
  else for (const p of parts) {
    const name = String(p?.part ?? '').trim();
    if (!name) faults.push('"parts": each entry needs a "part"');
    else if (String(p.lacks ?? '').trim() && !String(p.ran ?? '').trim()) needs.push(name);
    else if (!String(p.ran ?? '').trim()) faults.push(`part "${name}" was not run and gives no "ran" and no "lacks" (what this machine lacks)`);
  }
  return { faults, needs };
}
