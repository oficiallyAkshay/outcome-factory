// A step may hand the engine a list of leftover branches to delete (`deleteBranches` in its answer), because a job on another
// machine may push only its own ticket's branch. A branch is deleted only when all of these hold: its name starts with the
// engine's prefix, its newest pull request is merged or closed (none is open), no open run uses it, and its last commit is still
// on that pull request. Every branch that stays is reported with its reason. No other branch is ever deleted.
import { recordedTicket } from './pull-record.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';

const SAFE = /^[A-Za-z0-9._\/-]+$/;

export async function deleteLeftovers(db, hub, names, { prefix = 'of/' } = {}) {
  const live = new Set(db.openRuns().map(r => branchFor(r.ticket, prefix)));
  const deleted = [], kept = [];
  for (const branch of [...new Set(names)].slice(0, 50)) {
    const keep = reason => kept.push({ branch, reason });
    if (typeof branch !== 'string' || !SAFE.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) { kept.push({ branch: String(branch).slice(0, 100), reason: 'not a branch name' }); continue; }
    if (!branch.startsWith(prefix)) { keep(`the name does not start with ${prefix}`); continue; }
    const owner = recordedTicket(db, { repo: hub.slug, branch });
    if (live.has(branch) || (owner && db.openRuns().some(r => r.ticket === owner))) { keep('an open run uses it'); continue; }
    let facts;
    try { facts = await hub.branchFacts(branch); } catch (e) { keep(`it could not be read: ${String(e?.message ?? e).slice(0, 100)}`); continue; }
    if (!facts?.tip) { keep('it is not on the remote'); continue; }
    const prs = facts.prs ?? [];
    if (!prs.length) { keep('it has no pull request'); continue; }
    if (prs.some(p => p.state === 'OPEN')) { keep('its pull request is open'); continue; }
    const last = prs.reduce((a, b) => (b.number > a.number ? b : a));
    if (last.state !== 'MERGED' && last.state !== 'CLOSED') { keep(`its pull request is ${String(last.state).toLowerCase()}`); continue; }
    if (last.head !== facts.tip) { keep('its last commit is not on the pull request'); continue; }
    try { await hub.deleteBranch(branch); deleted.push(branch); } catch (e) { keep(`the delete failed: ${String(e?.message ?? e).slice(0, 100)}`); }
  }
  return { deleted, kept };
}
