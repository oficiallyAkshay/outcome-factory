import { oldConflict } from './error-kind.mjs';

// Does an instruction no agent has taken yet tell the ticket's build to rewrite its branch (src/runner.mjs redo: a rebase on main,
// one commit on top of main, a commit the outbound screen refused that the branch already holds)? That step needs a force push, which the job service on the other machine refuses by design.
export function rewriteDue(db, id) {
  if (!id) return false;
  const all = db.entries(id, 'instruction'), given = new Set(all.map(e => e.body?.given).filter(Boolean));
  return all.some(e => e.body?.rewrites && !oldConflict(e.body) && !given.has(e.key));
}
