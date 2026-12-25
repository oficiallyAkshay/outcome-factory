// The one writer of a Done-when line's proof (owner, 2026-12-20): the planner's goal, a filing plan and a review that adds a proof all
// write through writeProofs, and the draft check reads the same faults. A proof is the typed record of src/proof-typed.mjs, stored on
// the engine's line (src/db.mjs setTypedProof); no proof text goes into the outcome's description.
import { repoKeyOf } from './child.mjs';
import { alwaysTrue } from './proof-standard.mjs';
import { proofFaults, faultText, loosenings, judgedTargetFault, proofChanges, measureFault } from './proof-typed.mjs';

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

export function proofsFaults(proofs, lines, { machines, repos, repoInfo, standard } = {}) {
  if (repoInfo && Array.isArray(proofs)) { const r = resolveProofRepos(proofs, repoInfo); if (r.faults.length) return r.faults.map(f => `proofs: ${f}`); proofs = r.proofs; }
  const have = typeof lines === 'number' ? Array.from({ length: lines }, (_, i) => ({ line: i + 1 })) : lines ?? [];
  if (proofs === undefined) return [];
  if (!Array.isArray(proofs)) return ['proofs is not a list of { line, proof }'];
  const out = [], seen = new Set();
  proofs.forEach((p, i) => {
    const at = `proofs[${i}]`, l = have.find(x => x.line === p?.line || (x.key && x.key === p?.line));
    if (!l) return out.push(`${at}: line ${JSON.stringify(p?.line)} is not a Done-when line of the outcome`);
    if (seen.has(l.line)) return out.push(`${at}: line ${l.line} has a proof already in this list`);
    seen.add(l.line);
    const same = l.proof && !proofChanges(l.proof, p.proof).length; // an unchanged old proof is not refused for what it never named
    const f = proofFaults(p.proof, { machines: machines?.length ? machines : undefined, repos, select: true }).filter(x => !(same && x.field.startsWith('source.evidence'))); // no list set: any named machine
    const target = judgedTargetFault(p.proof);
    if (f.length || (target && !same)) out.push(`${at}: line ${l.line} proof is refused: ${[f.length ? faultText(f) : '', same ? '' : target ?? ''].filter(Boolean).join('; ')}`);
    else if (standard && !same && p.proof && typeof p.proof === 'object' && 'measure' in p.proof && (typeof p.proof.measure !== 'string' || !p.proof.measure.trim())) out.push(`${at}: line ${l.line} proof is refused: give "measure", plain words for what the target counts or what is true`);
    else if (standard && !same && alwaysTrue(p.proof?.target)) out.push(`${at}: line ${l.line} proof is refused: the target is true for every value, give one a value can miss`);
    else if (p.proof?.source?.type === 'judged-text' && titleOnlyQuestion(p.proof.source.question, l.text)) out.push(`${at}: line ${l.line} proof is refused: the question only repeats the line title; ask for what the line's detail names, with a source that reaches it`);
  });
  return out;
}

// A line's other way to be covered: a short reason that names what settles it with no proof, given in `reasons`
// ([{ line, reason }], line the 1-based number or the key of a line). Every line of a new outcome has a typed proof or a reason; the
// engine never guesses from a line's words which one it needs.
export const REASON_MAX = 200;
const haveOf = lines => (typeof lines === 'number' ? Array.from({ length: lines }, (_, i) => ({ line: i + 1 })) : lines ?? []);
const lineOf = (have, ref) => have.find(x => x.line === ref || (x.key && x.key === ref));
export function reasonsFaults(reasons, lines) {
  if (reasons === undefined) return [];
  if (!Array.isArray(reasons)) return ['reasons is not a list of { line, reason }'];
  const have = haveOf(lines), out = [], seen = new Set();
  reasons.forEach((r, i) => {
    const at = `reasons[${i}]`, l = lineOf(have, r?.line), why = typeof r?.reason === 'string' ? r.reason.trim() : '';
    if (!l) return out.push(`${at}: line ${JSON.stringify(r?.line)} is not a Done-when line of the outcome`);
    if (seen.has(l.line)) return out.push(`${at}: line ${l.line} has a reason already in this list`);
    seen.add(l.line);
    if (!why) out.push(`${at}: line ${l.line} has an empty reason`);
    else if (why.length > REASON_MAX) out.push(`${at}: line ${l.line} reason is longer than ${REASON_MAX} characters; say in one short sentence what settles it with no proof`);
  });
  return out;
}

// Each line of `lines` that has neither a proof in `proofs` nor a reason in `reasons`: one fault each, naming the line and both fixes.
// A proof or a reason that is itself refused still covers its line: its own fault says what is wrong.
export function uncoveredFaults(proofs, reasons, lines) {
  const have = haveOf(lines), covered = new Set();
  for (const p of Array.isArray(proofs) ? proofs : []) covered.add(lineOf(have, p?.line)?.line);
  for (const r of Array.isArray(reasons) ? reasons : []) covered.add(lineOf(have, r?.line)?.line);
  return have.filter(l => !covered.has(l.line)).map(l => `line ${l.line}${l.text ? ` ("${String(l.text).split('\n')[0].slice(0, 60)}")` : ''} has no proof and no reason: give a typed proof for it in outcome.proofs, or a short reason in outcome.reasons that names what settles it with no proof`);
}

// The reasons kept by the engine, by the outcome and the line's title (a line's number moves when lines are added, its title does not):
// writeReasons stores each { line (the 1-based number in `titles`), reason }; reasonsOf reads them back as a Map of title to reason.
const titleKey = t => String(t ?? '').split('\n')[0].replace(/\s*\\?\[[a-z0-9][a-z0-9-]*\\?\]\s*$/, '').trim().toLowerCase();
export function writeReasons(db, outcome, reasons, titles) {
  const have = reasonsOf(db, outcome), next = {};
  for (const r of Array.isArray(reasons) ? reasons : []) if (Number.isInteger(r?.line) && titles[r.line - 1] !== undefined && String(r.reason ?? '').trim()) next[titleKey(titles[r.line - 1])] = String(r.reason).trim();
  if (Object.keys(next).length) db.kv(`lineReasons:${outcome}`, JSON.stringify({ ...Object.fromEntries(have), ...next }));
}
export const reasonsOf = (db, outcome) => new Map(Object.entries(JSON.parse(db.kv(`lineReasons:${outcome}`) ?? '{}')));
export const reasonKey = titleKey;

// The faults of a new outcome's lines: its proofs, its reasons, and each line with neither.
export function coverFaults(proofs, reasons, lines, opts = {}) {
  const unnamed = (Array.isArray(proofs) ? proofs : []).flatMap((p, i) => { const f = measureFault(p?.proof); return f ? [`proofs[${i}]: line ${p.line} proof is refused: ${f}`] : []; });
  return [...proofsFaults(proofs, lines, { ...opts, standard: true }), ...unnamed, ...reasonsFaults(reasons, lines), ...uncoveredFaults(proofs, reasons, lines)];
}

// A short repository name in a proof's source (or its evidence) becomes the full owner/name of the one repository of `info`
// (adapters.repos: { key: { github } }) that it names, by its key or by the name part of its GitHub name; a name that matches no
// repository, or more than one, is a fault, since a proof that names a repository the engine cannot find is never read.
// Returns { proofs: a copy with each name resolved, faults }. A name with a slash is taken as given.
export function resolveProofRepos(proofs, info) {
  const faults = [], keys = Object.keys(info ?? {});
  const full = name => {
    if (typeof name !== 'string' || name.includes('/')) return name;
    const key = repoKeyOf(name, info), gh = key && info[key]?.github;
    if (gh) return gh;
    faults.push(`source.repo "${name}" matches no repository of the engine${keys.length ? ` (${keys.join(', ')})` : ''}: give a key or owner/name of one it has`);
    return name;
  };
  const src = (s, at) => {
    if (!s || typeof s !== 'object') return s;
    const out = { ...s };
    if (typeof out.repo === 'string') out.repo = full(out.repo);
    if (Array.isArray(out.evidence)) out.evidence = out.evidence.map(e => src(e));
    return out;
  };
  const out = (proofs ?? []).map(p => (p?.proof?.source ? { ...p, proof: { ...p.proof, source: src(p.proof.source) } } : p));
  return { proofs: out, faults: [...new Set(faults)] };
}

// Writes each proof on its line of `outcome`, all or none: a list with a fault throws, naming each, and writes nothing. by: who writes
// ('owner', or an agent's name). An edit that loosens a line's proof (src/proof-typed.mjs loosenings) is the owner's only: from anyone
// else it throws with code 'owner_only'. Each edit of a proof is recorded on its line (src/db.mjs setTypedProof).
export function writeProofs(db, outcome, proofs, { machines, repos, repoInfo, by = 'agent', standard } = {}) {
  if (!proofs?.length) return 0;
  if (repoInfo) {
    const r = resolveProofRepos(proofs, repoInfo);
    if (r.faults.length) throw Object.assign(new Error(`${outcome}: ${r.faults.join('; ')}`), { faults: r.faults });
    proofs = r.proofs;
  }
  const lines = db.lines(outcome), faults = proofsFaults(proofs, lines, { machines, repos, standard });
  if (faults.length) throw Object.assign(new Error(`${outcome}: ${faults.join('; ')}`), { faults });
  const at = p => lines.find(x => x.line === p.line || (x.key && x.key === p.line));
  if (by !== 'owner') {
    const loose = proofs.flatMap(p => loosenings(at(p).proof, p.proof).map(r => `line ${at(p).line}: ${r}`));
    if (loose.length) throw Object.assign(new Error(`${outcome}: only the owner loosens a proof: ${loose.join('; ')}`), { faults: loose, code: 'owner_only' });
  }
  db.tx(() => { for (const p of proofs) db.setTypedProof(outcome, at(p).line, p.proof, by); });
  return proofs.length;
}
