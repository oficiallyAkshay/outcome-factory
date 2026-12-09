// Stray pull requests: an open pull request on the engine's branch prefix whose ticket has no live run, and whose
// last run did not end done (a runbook may leave its pull request open on purpose). Each is closed with a comment,
// or with strays 'adopt' an open ticket keeps it: the ticket starts again and its run reuses the pull request,
// as each ticket has one branch. A pull request no open ticket can take is closed either way, and so is the pull request of
// a ticket whose last `limit` runs (the policy's startFails) all failed: adopting it again would only repeat the failure.
import { branchFor } from '../adapters/agent/worktree.mjs';
import { DEFAULT_POLICY } from './policy.mjs';

export async function settleStrays(db, hubs, { strays = 'close', prefix = 'of/', limit = DEFAULT_POLICY.startFails } = {}) {
  const open = new Set(db.openRuns().map(r => r.ticket)); // OPEN_RUN, the one list of live states
  const byBranch = new Map(db.tickets().map(t => [branchFor(t.id, prefix), t]));
  for (const hub of hubs) {
    for (const pr of await hub.openPrs(prefix)) {
      const t = byBranch.get(pr.head);
      if (t && open.has(t.id)) continue;
      if (t && db.runsOf(t.id).at(-1)?.state === 'done') continue;
      const runs = t ? db.runsOf(t.id) : [];
      const adopt = strays === 'adopt' && t?.intent === 'open' && !(runs.length >= limit && runs.slice(-limit).every(r => r.state === 'failed'));
      const note = error => t && db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key: `stray:${pr.head}:${pr.number}:${adopt ? 'adopt' : 'close'}` });
      if (adopt) { db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'strays', type: 'restart', ticket: t.id }); note(`adopted pull request ${pr.number}: it had no live run`); continue; }
      await hub.closePr(pr.number, `Closed by Outcome Factory: no live run holds this pull request${t ? ` (ticket ${t.id})` : ''}. The branch stays.`);
      note(`closed pull request ${pr.number}: ${strays === 'adopt' && t?.intent === 'open' ? `the last ${limit} runs of its ticket failed` : 'it had no live run'}`);
    }
  }
}
