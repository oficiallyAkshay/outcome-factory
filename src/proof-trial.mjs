// The trial of a proof edit (POST /api/tickets/:id/lines/:line/proof/trial): what the save would answer, with nothing written.
// It IS the save: the one proof writer and the count run inside a transaction that is then rolled back, so the trial and the PUT
// can never judge a draft in two ways. Nothing is awaited inside the transaction.
import { writeProofs, resolveProofRepos } from './proof-write.mjs';
import { proveLines } from './proof-watch.mjs';
import { proofFaults, judgedTargetFault, proofChanges, loosenings } from './proof-typed.mjs';

const UNDO = Symbol('undo');
const RESTARTS = new Set(['source', 'readOn']);

// The draft as the writer stores it: a short repository name in its source becomes owner/name.
const resolved = (line, proof, repoInfo) => (repoInfo ? resolveProofRepos([{ line, proof }], repoInfo) : { proofs: [{ proof }], faults: [] });

// Why the writer refused the draft, one { field, reason } each.
function faultsOf(refused, l, draft, { machines, repos, repoInfo }) {
  if (refused.code === 'owner_only') return refused.faults.map(f => ({ field: 'proof', reason: `only the owner loosens a proof: ${f}` }));
  const r = resolved(l.line, draft, repoInfo);
  if (r.faults.length) return r.faults.map(reason => ({ field: 'source.repo', reason }));
  const proof = r.proofs[0].proof, same = l.proof && !proofChanges(l.proof, proof).length;
  const out = proofFaults(proof, { machines: machines?.length ? machines : undefined, repos, select: true }).filter(x => !(same && x.field.startsWith('source.evidence')));
  const target = !same && judgedTargetFault(proof);
  if (target) out.push({ field: 'target', reason: target });
  // What is left is the writer's rule with no field of its own: a judged question that only repeats the line's title.
  return out.length ? out : refused.faults.map(reason => ({ field: 'source.question', reason }));
}

// The trial of `draft` on line `l`, saved by `by`: { ok, faults, loosens, restarts, kept, dropped, view }. `options` are the
// writer's (machines, repos, repoInfo); `view` reads the line's typed proof as GET gives it now.
//   restarts: the source or the machine changes, so the count starts again.
//   kept, dropped: of the readings that count now, how many still count after the save, and how many no longer do.
export async function trialProof(db, outcome, l, { proof: draft, by }, { view, ...options }) {
  const was = view().checkIns;
  let after = null, counted = null, refused = null;
  try {
    db.tx(() => {
      writeProofs(db, outcome, [{ line: l.line, proof: draft }], { ...options, by });
      counted = proveLines(db, outcome);
      after = view();
      throw UNDO;
    });
  } catch (e) {
    if (e !== UNDO) { if (!e.faults) throw e; refused = e; }
  }
  await counted;
  if (refused) {
    const proof = refused.code === 'owner_only' ? resolved(l.line, draft, options.repoInfo).proofs[0].proof : null;
    return { ok: false, faults: faultsOf(refused, l, draft, options), loosens: proof ? loosenings(l.proof, proof) : [], restarts: false, kept: 0, dropped: 0, view: null };
  }
  const { line: _line, key: _key, ...typed } = after;
  const proof = resolved(l.line, draft, options.repoInfo).proofs[0].proof;
  // The same stored rows in the same order: a save deletes and adds none.
  const readings = was.map((c, i) => (c.kind === 'value' && c.counts ? typed.checkIns[i]?.counts === true : null)).filter(x => x !== null);
  return { ok: true, faults: [], loosens: loosenings(l.proof, proof), restarts: proofChanges(l.proof, proof).some(c => RESTARTS.has(c.field)),
    kept: readings.filter(Boolean).length, dropped: readings.filter(x => !x).length, view: typed };
}
