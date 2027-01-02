// Where a plan of the filing door goes, and what of it is new (owner, 2026-12-30: every audit files one bucket of tickets). One audit
// round holds one open fix outcome: a later plan of that audit goes into it, and the door places it, never sending the plan back for a
// new title. Each plan line that says what an open line of that outcome says is not added again. Pure reads of the board; the plan is
// changed in place and what it dropped is kept in `repeated`.
import { isOpenOutcome } from './board-facts.mjs';
import { lineTitle } from './outcome-file.mjs';
import { proofSig } from './round-lines.mjs';

// The open fix outcome an audit's plan goes into: the oldest open outcome under its round. Null when the round holds none. Pure.
export function bucketOf(db, round, parentJob = 'review', skip = []) {
  const open = round ? db.children(round).filter(c => !skip.includes(c.id) && isOpenOutcome(db, c, parentJob)) : [];
  return [...open].sort((a, b) => (Number(a.created) || 0) - (Number(b.created) || 0) || String(a.id).localeCompare(String(b.id)))[0]?.id ?? null;
}

const keyAt = lines => lines.map(l => /\\?\[([a-z0-9][a-z0-9-]*)\\?\]\s*$/i.exec(String(l).split('\n')[0])?.[1] ?? null);

// Reshape the plan `p` (src/filing-door.mjs shapePlan) to what is new. home: the open outcome it goes into, or null for a new outcome. After it:
//  - p.tickets: the tickets, each with its final line number (an existing line of home, or a new one counted from p.base);
//  - p.lines, p.proofs, p.reasons: the new lines only, numbered from 1 (so the checks read them as a new outcome's lines);
//  - p.base: the number of lines home holds now (the new lines follow them);
//  - p.repeated: [{ planLine, line, text }] the lines not added.
export function placePlan(db, p, { home = null } = {}) {
  const lines = p.lines, keys = keyAt(lines);
  const had = home ? db.lines(home.id) : [];
  const open = had.filter(l => l.state !== 'met').map(l => ({ line: l.line, title: lineTitle(l.text), sig: proofSig(l.proof) }));
  const sigAt = i => proofSig((Array.isArray(p.proofs) ? p.proofs : []).find(x => x?.line === i + 1)?.proof);
  // Each plan line: the open line of home that says the same (the same title or the same proof), if any.
  const same = lines.map((t, i) => open.find(l => lineTitle(t).toLowerCase() === l.title.toLowerCase() || (!!sigAt(i) && sigAt(i) === l.sig)) ?? null);
  const lineOf = t => (t.line != null ? t.line : t.lineKey && keys.includes(t.lineKey) ? keys.indexOf(t.lineKey) + 1 : null);
  const fresh = lines.map((_, i) => i).filter(i => !same[i]);
  const base = had.length;
  const finalNo = i => (same[i] ? same[i].line : fresh.includes(i) ? base + fresh.indexOf(i) + 1 : null);
  p.repeated = lines.map((t, i) => (same[i] ? { planLine: i + 1, line: same[i].line, text: lineTitle(t) } : null)).filter(Boolean);
  const proofs = (Array.isArray(p.proofs) ? p.proofs : []), reasons = (Array.isArray(p.reasons) ? p.reasons : []);
  const num = x => fresh.indexOf((x?.line ?? 0) - 1) + 1;
  const tickets = p.tickets.map(t => { const at = lineOf(t); return { ...t, line: at == null ? null : (finalNo(at - 1) ?? t.line) }; });
  Object.assign(p, {
    tickets, base,
    lines: fresh.map(i => lines[i]),
    proofs: Array.isArray(p.proofs) ? proofs.filter(x => num(x) > 0).map(x => ({ ...x, line: num(x) })) : p.proofs,
    reasons: Array.isArray(p.reasons) ? reasons.filter(x => num(x) > 0).map(x => ({ ...x, line: num(x) })) : p.reasons,
  });
  return p;
}
