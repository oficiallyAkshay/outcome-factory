// A stray is an open pull request on the engine's branch prefix whose ticket has no live run and whose last run did
// not end done, or whose last run ended done though its runbook checks the landing. It is closed, or with strays 'adopt' an open
// ticket keeps it: the ticket starts again and its run reuses the pull request, as each ticket has one branch.
// A ticket whose last `limit` runs (the policy's startFails) all failed is closed either way: adopting it again
// would only repeat the failure.
import { branchFor } from '../adapters/agent/worktree.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { recordedTicket, alarmUnmatched } from './pull-record.mjs';
import { landingWait } from './landing.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

export async function settleStrays(db, hubs, { strays = 'close', prefix = 'of/', limit = DEFAULT_POLICY.startFails } = {}) {
  const open = new Set(db.openRuns().map(r => r.ticket)); // OPEN_RUN, the one list of live states
  const byBranch = new Map(db.tickets().map(t => [branchFor(t.id, prefix), t]));
  for (const hub of hubs) {
    const prs = await guarded(db, { name: 'strays', target: hub.slug ?? 'repository', settings: { strays, prefix }, named: true }, () => hub.openPrs(prefix));
    if (prs === SKIPPED) continue; // a repository whose list is refused is read once (src/refused-call.mjs)
    for (const pr of prs) {
      const id = recordedTicket(db, { repo: hub.slug, number: pr.number, branch: pr.head }), t = (id && db.ticket(id)) || byBranch.get(pr.head) || (pr.head.startsWith(prefix) ? db.ticket(pr.head.slice(prefix.length)) ?? db.ticket(/^([A-Za-z][A-Za-z0-9]*-\d+)-/.exec(pr.head.slice(prefix.length))?.[1] ?? '') : null); // an old branch is named by its ticket id, with or without a word after it
      if (!t) alarmUnmatched(db, { repo: hub.slug ?? 'repository', number: pr.number, branch: pr.head });
      if (t && open.has(t.id)) continue;
      const runs = t ? db.runsOf(t.id) : [], last = runs.at(-1);
      if (last?.state === 'done') {
        // A runbook with no check of the landing leaves its pull request open on purpose. One with it never ends with work left open: the
        // pull request of the last run brings its ticket back, to finish the landing; one of an earlier run is closed.
        if (!landingWait(db.runbookOf(last.id))) continue;
        const mine = db.pr(last.id) === pr.number;
        if (mine && t.stage === 'done') continue; // a done ticket never opens again: src/stale-prs.mjs merges it or closes it
        const say = error => db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key: `stray:${pr.head}:${pr.number}:done` });
        if (mine && !say(`pull request ${pr.number} is still open after its ticket ended`)) continue; // brought back once
        if (mine) db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'strays', type: 'restart', ticket: t.id, payload: { note: `Pull request ${pr.number} of this ticket is still open. Finish it: merge it, or close it with the reason when main holds the work.` } });
        else { await hub.closePr(pr.number, `Closed by Outcome Factory: ticket ${t.id} ended with another pull request, and no live run holds this one. The branch stays.`); say(`closed pull request ${pr.number}: its ticket ended with another one`); }
        continue;
      }
      const adopt = strays === 'adopt' && t?.intent === 'open' && !(runs.length >= limit && runs.slice(-limit).every(r => r.state === 'failed'));
      const note = error => t && db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key: `stray:${pr.head}:${pr.number}:${adopt ? 'adopt' : 'close'}` });
      if (adopt) { db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'strays', type: 'restart', ticket: t.id }); note(`adopted pull request ${pr.number}: it had no live run`); continue; }
      await hub.closePr(pr.number, `Closed by Outcome Factory: no live run holds this pull request${t ? ` (ticket ${t.id})` : ''}. The branch stays.`);
      note(`closed pull request ${pr.number}: ${strays === 'adopt' && t?.intent === 'open' ? `the last ${limit} runs of its ticket failed` : 'it had no live run'}`);
    }
  }
}
