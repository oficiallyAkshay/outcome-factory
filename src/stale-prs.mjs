// A finished change must reach main by itself. An open pull request on the engine's branches that has sat for STALE_MS (30 minutes), whose ticket has
// no live run and has had none for STALE_MS, is taken one of two ways: green and clean, it is merged here; red, in conflict or behind
// main, its ticket starts again, so an agent fixes it. Work that waits for the owner's look is left alone. One pass every 5 minutes.
import { branchFor } from '../adapters/agent/worktree.mjs';
import { recordedTicket } from './pull-record.mjs';
import { needsLook } from './landing.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

export const STALE_MS = 30 * 60_000;

// What the pull request reads as: 'clean' (merge it), 'dirty' (red, conflicting or behind main) or null (checks still run, or GitHub has not said).
export function readiness(p) {
  if (!p || p.state !== 'open' || p.unknown || p.refused) return null; // a draft or a rule-blocked pull request: GitHub refuses the merge, and no agent can change that
  const c = p.checks ?? {};
  if (p.conflicting || p.behind || c.failing?.length) return 'dirty';
  return c.pending?.length || c.missing?.length || c.onMain?.length ? null : 'clean';
}

export async function landStale(db, hubs, { prefix = 'of/', afterMs = STALE_MS, now = () => Date.now() } = {}) {
  const open = new Set(db.openRuns().map(r => r.ticket));
  const byBranch = new Map(db.tickets().map(t => [branchFor(t.id, prefix), t]));
  for (const hub of hubs) {
    if (!hub?.openPrsAged) continue;
    const prs = await guarded(db, { name: 'stale-prs', target: hub.slug ?? 'repository', settings: { prefix }, named: true }, () => hub.openPrsAged(prefix));
    if (prs === SKIPPED) continue;
    for (const pr of prs) {
      if (!pr.created || now() - pr.created < afterMs) continue;
      const id = recordedTicket(db, { repo: hub.slug, number: pr.number, branch: pr.head });
      const t = (id && db.ticket(id)) || byBranch.get(pr.head) || (pr.head.startsWith(prefix) ? db.ticket(pr.head.slice(prefix.length)) : null);
      if (!t || open.has(t.id)) continue;
      const last = db.runsOf(t.id).at(-1);
      if (last && now() - Number(last.ended ?? last.started ?? 0) < afterMs) continue;
      const p = await hub.pr(pr.number), ready = readiness(p);
      if (!ready) continue;
      const say = (key, error) => db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key });
      if (ready === 'clean') {
        if (needsLook(db, t)) continue;
        try { await hub.mergePr(pr.number, p.head); say(`stale:merge:${pr.number}:${p.head}`, `merged pull request ${pr.number}: it was green and clean with no run on its ticket`); }
        catch (e) { say(`stale:merge:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`, `pull request ${pr.number} is green and clean but did not merge: ${e?.message ?? e}`); }
        continue;
      }
      // Only cancelled checks (a cut run, not a fault of the change), no conflict, not behind main: the checks run again, no agent is needed.
      if (p.checks?.cancelledAt && !p.conflicting && !p.behind && hub.rerunFailed) {
        const key = `stale:rerun:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`;
        if (!say(key, `pull request ${pr.number} has only cancelled checks and no run works on its ticket: the checks run again`)) continue; // once a window
        try { await hub.rerunFailed(pr.number); }
        catch (e) { say(`${key}:refused`, `pull request ${pr.number} has only cancelled checks but they did not start again: ${e?.message ?? e}`); }
        continue;
      }
      if (!say(`stale:restart:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`, `pull request ${pr.number} is not ready to merge and no run works on its ticket: the ticket starts again`)) continue;
      db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'stale-prs', type: 'restart', ticket: t.id,
        payload: { note: `Pull request ${pr.number} of this ticket has been open for over 30 minutes and is not ready to merge (red checks, a conflict or behind main). Finish it: fix it and merge it, or close it with the reason when main holds the work.` } });
    }
  }
}
