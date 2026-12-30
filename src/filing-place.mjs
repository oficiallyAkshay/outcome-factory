// Where a plan of the filing door goes, and what of it is new (owner, 2026-12-30: every audit files one bucket of tickets and checks each
// finding for a copy first). One audit round holds one open fix outcome: a later plan of that audit goes into it, and the door places it,
// never sending the plan back for a new title. Each plan line that says what an open line of that outcome says is not added again, and each
// ticket that a ticket of the board already covers (src/audit-copy.mjs) is not filed: the receipt names the one that covers it. Pure
// reads of the board; the plan is changed in place and what it dropped is kept in `covered` and `repeated`.
import { isOpenOutcome, holdsAsBlocker } from './board-facts.mjs';
import { lineTitle } from './outcome-file.mjs';
import { proofSig } from './round-lines.mjs';
import { sameFault, copiesOf, faultWords } from './audit-copy.mjs';

// The open fix outcome an audit's plan goes into: the open outcome under its round, the one whose title is closest to the plan's when
// the round holds several, else the oldest. Null when the round holds none. Pure.
export function bucketOf(db, round, title, parentJob = 'review', skip = []) {
  const open = round ? db.children(round).filter(c => !skip.includes(c.id) && isOpenOutcome(db, c, parentJob)) : [];
  if (open.length < 2) return open[0]?.id ?? null;
  const mine = faultWords(String(title ?? '').replace(/^parent:\s*/i, ''));
  const near = c => { const w = faultWords(String(c.title ?? '').replace(/^parent:\s*/i, '')); return [...mine].filter(x => w.has(x)).length; };
  return [...open].sort((a, b) => near(b) - near(a) || (Number(a.created) || 0) - (Number(b.created) || 0) || String(a.id).localeCompare(String(b.id)))[0].id;
}

const keyAt = lines => lines.map(l => /\\?\[([a-z0-9][a-z0-9-]*)\\?\]\s*$/i.exec(String(l).split('\n')[0])?.[1] ?? null);

// Reshape the plan `p` (src/filing-door.mjs shapePlan) to what is new. home: the open outcome it goes into, or null for a new outcome.
// owned: the keys of the tickets an earlier send of this plan made (never a copy). After it:
//  - p.tickets: the tickets that are filed, each with its final line number (an existing line of home, or a new one counted from p.base);
//  - p.lines, p.proofs, p.reasons: the new lines only, numbered from 1 (so the checks read them as a new outcome's lines);
//  - p.base: the number of lines home holds now (the new lines follow them);
//  - p.covered: [{ key, title, repo, id, why }] the tickets not filed; p.repeated: [{ planLine, line, text }] the lines not added;
//  - p.nothing: no ticket of the plan is filed.
// Throws when the board cannot be read.
// The candidates of a shaped plan for the copy check: its tickets with their body and the line each serves.
export const candsOf = p => p.tickets.map(t => ({ key: t.key, title: t.title, body: t.body, repo: t.repo, part: lineTitle(p.lines[(t.line ?? (t.lineKey ? keyAt(p.lines).indexOf(t.lineKey) + 1 : 0)) - 1] ?? '') }));

export function placePlan(db, p, { home = null, key, round = null, owned = new Set(), parentJob = 'review' } = {}) {
  const lines = p.lines, keys = keyAt(lines);
  const had = home ? db.lines(home.id) : [];
  const open = had.filter(l => l.state !== 'met').map(l => ({ line: l.line, title: lineTitle(l.text), sig: proofSig(l.proof) }));
  const sigAt = i => proofSig((Array.isArray(p.proofs) ? p.proofs : []).find(x => x?.line === i + 1)?.proof);
  // Each plan line: the open line of home that says the same, if any.
  const same = lines.map((t, i) => open.find(l => sameFault(lineTitle(t), l.title) || (!!sigAt(i) && sigAt(i) === l.sig)) ?? null);
  const lineOf = t => (t.line != null ? t.line : t.lineKey && keys.includes(t.lineKey) ? keys.indexOf(t.lineKey) + 1 : null);
  const found = copiesOf(db, candsOf(p), { round, parentJob, keep: c => owned.has(`filing:${key}:${c.key}`) });
  const covered = [], coveredBy = new Map();
  for (const { cand, copy } of found) if (copy) { covered.push({ key: cand.key, title: cand.title, repo: cand.repo, id: copy.id, by: copy.key ?? null }); coveredBy.set(cand.key, copy.id ?? copy.key); }
  const resolve = b => { let x = b; for (let n = 0; coveredBy.has(x) && n < 50; n++) x = coveredBy.get(x); return x; };
  const kept = p.tickets.filter(t => !coveredBy.has(t.key));
  // A line is new when no open line of home says it and some ticket of the plan that serves it is filed (or none serves it).
  const fresh = [];
  const keep = lines.map((_, i) => {
    if (same[i]) return false;
    const serving = p.tickets.filter(t => lineOf(t) === i + 1);
    return !serving.length || serving.some(t => !coveredBy.has(t.key));
  });
  const base = had.length;
  lines.forEach((_, i) => { if (keep[i]) fresh.push(i); });
  const finalNo = i => (same[i] ? same[i].line : keep[i] ? base + fresh.indexOf(i) + 1 : null);
  p.repeated = lines.map((t, i) => (same[i] ? { planLine: i + 1, line: same[i].line, text: lineTitle(t) } : null)).filter(Boolean);
  const proofs = (Array.isArray(p.proofs) ? p.proofs : []), reasons = (Array.isArray(p.reasons) ? p.reasons : []);
  const num = x => fresh.indexOf((x?.line ?? 0) - 1) + 1;
  const tickets = kept.map(t => {
    const at = lineOf(t), line = at == null ? null : (finalNo(at - 1) ?? t.line);
    // A blocker that is a ticket the plan did not file waits on the one that covers it, if that still holds; any other blocker is the check's to judge.
    const blockers = t.blockers.flatMap(b => { if (!coveredBy.has(b)) return [b]; const r = resolve(b); return kept.some(k => k.key === b || k.key === r) || (!p.tickets.some(x => x.key === r) && holdsAsBlocker(db.ticket(r), db)) ? [r] : []; });
    return { ...t, line, blockers };
  });
  Object.assign(p, {
    tickets, covered, base, nothing: !tickets.length && p.tickets.length > 0,
    lines: fresh.map(i => lines[i]),
    proofs: Array.isArray(p.proofs) ? proofs.filter(x => num(x) > 0).map(x => ({ ...x, line: num(x) })) : p.proofs,
    reasons: Array.isArray(p.reasons) ? reasons.filter(x => num(x) > 0).map(x => ({ ...x, line: num(x) })) : p.reasons,
  });
  return p;
}
