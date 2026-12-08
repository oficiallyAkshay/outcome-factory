// Stray pull requests: an open pull request on the engine's branch prefix whose ticket has no live run, and whose
// last run did not end done (a runbook may leave its pull request open on purpose). Each is closed with a comment,
// or with strays 'adopt' an open ticket keeps it: the ticket starts again and its run reuses the pull request,
// as each ticket has one branch. A pull request no open ticket can take is closed either way.
import { branchFor } from '../adapters/agent/worktree.mjs';

const LIVE = `state IN ('running','waiting','interrupted','cancelling')`;

export async function settleStrays(db, hubs, { strays = 'close', prefix = 'of/' } = {}) {
  const byBranch = new Map(db.tickets().map(t => [branchFor(t.id, prefix), t]));
  for (const hub of hubs) {
    for (const pr of await hub.openPrs(prefix)) {
      const t = byBranch.get(pr.head);
      if (t && db.runs(`ticket=? AND ${LIVE}`, t.id).length) continue;
      if (t && db.runs('ticket=? ORDER BY started DESC LIMIT 1', t.id)[0]?.state === 'done') continue;
      const note = error => t && db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key: `stray:${pr.head}:${pr.number}:${strays}` });
      if (strays === 'adopt' && t?.intent === 'open') { db.reopen(t.id); note(`adopted pull request ${pr.number}: it had no live run`); continue; }
      await hub.closePr(pr.number, `Closed by Outcome Factory: no live run holds this pull request${t ? ` (ticket ${t.id})` : ''}. The branch stays.`);
      note(`closed pull request ${pr.number}: it had no live run`);
    }
  }
}
