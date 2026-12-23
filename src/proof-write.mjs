// The one writer of a Done-when line's proof (owner, 2026-12-20): the planner's goal, a filing plan and a review that adds a proof all
// write through writeProofs, and the draft check reads the same faults. A proof is the typed record of src/proof-typed.mjs, stored on
// the engine's line (src/db.mjs setTypedProof); no proof text goes into the outcome's description.
import { proofFaults, faultText, loosenings } from './proof-typed.mjs';

// Each fault of proofs ([{ line, proof }], line the 1-based number or the key of a line), one sentence each: a line that is not one of
// `lines` ([{ line, key }], or a count), a line given twice, and each fault proofFaults names. machines: the engine's settings
// (filing.machines), the machines a proof may be read on. repos: the keys of adapters.repos, the bare repository names a GitHub source may name.
// A judged question that only repeats the line's title (with or without a wrapper such as "Is this line true now: <title>?") proves
// little: a yes restates the title. It must ask for something the title does not say, built from the line's detail.
const WRAP = new Set(['is', 'this', 'line', 'true', 'now', 'it', 'that', 'the', 'a', 'still', 'does', 'hold', 'currently', 'are', 'was', 'done', 'met', 'yes', 'or', 'no']);
const words = s => String(s ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
export function titleOnlyQuestion(question, title) {
  const t = words(title).join(' '), q = words(question);
  if (!t || !q.length) return false;
  const rest = ` ${q.join(' ')} `.replace(` ${t} `, ' ').trim().split(' ').filter(w => w && !WRAP.has(w));
  return ` ${q.join(' ')} `.includes(` ${t} `) && rest.length === 0;
}

export function proofsFaults(proofs, lines, { machines, repos } = {}) {
  const have = typeof lines === 'number' ? Array.from({ length: lines }, (_, i) => ({ line: i + 1 })) : lines ?? [];
  if (proofs === undefined) return [];
  if (!Array.isArray(proofs)) return ['proofs is not a list of { line, proof }'];
  const out = [], seen = new Set();
  proofs.forEach((p, i) => {
    const at = `proofs[${i}]`, l = have.find(x => x.line === p?.line || (x.key && x.key === p?.line));
    if (!l) return out.push(`${at}: line ${JSON.stringify(p?.line)} is not a Done-when line of the outcome`);
    if (seen.has(l.line)) return out.push(`${at}: line ${l.line} has a proof already in this list`);
    seen.add(l.line);
    const f = proofFaults(p.proof, { machines: machines?.length ? machines : undefined, repos }); // no list set: any named machine
    if (f.length) out.push(`${at}: line ${l.line} proof is refused: ${faultText(f)}`);
    else if (p.proof?.source?.type === 'judged-text' && titleOnlyQuestion(p.proof.source.question, l.text)) out.push(`${at}: line ${l.line} proof is refused: the question only repeats the line title; ask for what the line's detail names, with a source that reaches it`);
  });
  return out;
}

// Writes each proof on its line of `outcome`, all or none: a list with a fault throws, naming each, and writes nothing. by: who writes
// ('owner', or an agent's name). An edit that loosens a line's proof (src/proof-typed.mjs loosenings) is the owner's only: from anyone
// else it throws with code 'owner_only'. Each edit of a proof is recorded on its line (src/db.mjs setTypedProof).
export function writeProofs(db, outcome, proofs, { machines, repos, by = 'agent' } = {}) {
  if (!proofs?.length) return 0;
  const lines = db.lines(outcome), faults = proofsFaults(proofs, lines, { machines, repos });
  if (faults.length) throw Object.assign(new Error(`${outcome}: ${faults.join('; ')}`), { faults });
  const at = p => lines.find(x => x.line === p.line || (x.key && x.key === p.line));
  if (by !== 'owner') {
    const loose = proofs.flatMap(p => loosenings(at(p).proof, p.proof).map(r => `line ${at(p).line}: ${r}`));
    if (loose.length) throw Object.assign(new Error(`${outcome}: only the owner loosens a proof: ${loose.join('; ')}`), { faults: loose, code: 'owner_only' });
  }
  db.tx(() => { for (const p of proofs) db.setTypedProof(outcome, at(p).line, p.proof, by); });
  return proofs.length;
}
