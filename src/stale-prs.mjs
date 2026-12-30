// A finished change must reach main by itself. An open pull request on the engine's branches that has sat for STALE_MS (30 minutes), whose ticket has
// no live run and has had none for STALE_MS, is taken one of these ways: green and clean, it is merged here; red, in conflict or behind
// main, its ticket starts again, so an agent fixes it; cancelled checks only, they run again; a draft or rule-blocked one, or one already
// restarted twice on the same head, is closed and its ticket starts again for a new pull request; one with no ticket is closed when failed
// or in conflict. Work that waits for the owner's look is left alone. One pass every 5 minutes.
import { branchFor } from '../adapters/agent/worktree.mjs';
import { recordedTicket } from './pull-record.mjs';
import { storePullCounts } from './pull-counts.mjs';
import { needsLook, landWait } from './landing.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

export const STALE_MS = 30 * 60_000;
const RESTARTS = 2; // restarts on one head before its pull request is closed
const RERUNS = 2; // reruns of cancelled checks on one head (the landing step's one included) before an agent takes the pull request up

// What the pull request reads as: 'clean' (merge it), 'dirty' (red, conflicting, behind main, or with a required check that never reported once `aged`:
// the wait is over and nothing still runs) or null (checks still run, or GitHub has not said).
export function readiness(p, { aged = false } = {}) {
  if (!p || p.state !== 'open' || p.unknown || p.refused) return null; // a draft or a rule-blocked pull request: GitHub refuses the merge, and no agent can change that
  const c = p.checks ?? {};
  if (p.conflicting || p.behind || c.failing?.length) return 'dirty';
  if (c.missing?.length && aged && !c.pending?.length) return 'dirty';
  return c.pending?.length || c.missing?.length || c.onMain?.length ? null : 'clean';
}

export async function landStale(db, hubs, { prefix = 'of/', afterMs = STALE_MS, now = () => Date.now() } = {}) {
  const open = new Set(db.openRuns().map(r => r.ticket));
  const byBranch = new Map(db.tickets().map(t => [branchFor(t.id, prefix), t]));
  const read = [];
  for (const hub of hubs) {
    if (!hub?.openPrsAged) continue;
    const repo = hub.slug ?? 'repository';
    read.push(repo);
    const prs = await guarded(db, { name: 'stale-prs', target: repo, settings: { prefix }, named: true }, () => hub.openPrsAged(prefix));
    if (prs === SKIPPED) { db.kvDelete(`openpulls:${repo}`); continue; } // a refused list: its count is unknown, not the old one
    db.kv(`openpulls:${repo}`, String(prs.length));
    for (const pr of prs) {
      if (!pr.created || now() - pr.created < afterMs) continue;
      const id = recordedTicket(db, { repo: hub.slug, number: pr.number, branch: pr.head });
      const t = (id && db.ticket(id)) || byBranch.get(pr.head) || (pr.head.startsWith(prefix) ? db.ticket(pr.head.slice(prefix.length)) : null);
      if (t && open.has(t.id)) { await wakeWaiting(db, hub, t, pr, afterMs, now); continue; }
      if (!t && !pr.head.startsWith(prefix)) continue;
      const window = Math.floor(now() / afterMs);
      if (!t) { await answerOrphan(db, hub, pr, window); continue; }
      const last = db.runsOf(t.id).at(-1);
      if (last && now() - Number(last.ended ?? last.started ?? 0) < afterMs) continue;
      const p = await hub.pr(pr.number), ready = readiness(p, { aged: true });
      const say = (key, error) => db.addEntry({ ticket: t.id, kind: 'finding', body: { error }, key });
      const unsaveable = p?.state === 'open' && (p.unknown || p.refused);
      // Cancelled checks that keep ending cancelled (a lost runner) are no fault a rerun clears: after RERUNS tries on this head the agent takes over.
      const reruns = db.entries(t.id, 'finding').filter(e => e.key && !e.key.endsWith(':refused') && (e.key.startsWith(`stale:rerun:${pr.number}:${p.head}:`) || (e.key.startsWith('cancel-rerun:') && e.key.endsWith(`:${p.head}`)))).length;
      const retry = p.checks?.cancelledAt && !p.conflicting && !p.behind && hub.rerunFailed && reruns < RERUNS;
      const tries = ready === 'dirty' && !retry
        ? db.entries(t.id, 'finding').filter(e => e.key?.startsWith(`stale:restart:${pr.number}:${p.head}:`)).length : 0;
      const stopped = t.stage === 'stopped' && ready === 'dirty' && !retry; // no agent will take it up: a restart of a stopped ticket starts no run
      // A done ticket never opens again: it is sent no restart, and a pull request no run can finish is closed.
      const done = t.stage === 'done', dead = done && ready === 'dirty' && !retry;
      if ((unsaveable || stopped || dead || tries >= RESTARTS) && hub.closePr && !needsLook(db, t)) {
        const why = unsaveable ? 'GitHub refuses to merge it (a draft or blocked by a rule)' : done ? 'its ticket is done, so no run finishes it' : stopped ? 'its ticket is stopped and the pull request is not ready to merge' : `its ticket was restarted twice on the same head and it is still not ready`;
        if (!say(`stale:close:${pr.number}:${p?.head ?? pr.head}`, `pull request ${pr.number} is closed: ${why}`)) continue;
        try { await hub.closePr(pr.number, `Closed by Outcome Factory: ${why}. The branch stays.${done ? '' : ' A new pull request for the same branch finishes the work.'}`); }
        catch (e) { say(`stale:close:${pr.number}:${p?.head ?? pr.head}:refused:${window}`, `pull request ${pr.number} did not close: ${e?.message ?? e}`); continue; }
        if (stopped || done) continue;
        db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'stale-prs', type: 'restart', ticket: t.id,
          payload: { note: `Pull request ${pr.number} of this ticket was closed (${why}). The branch is kept. Open a new pull request for the same branch and finish the work.` } });
        continue;
      }
      if (!ready) continue;
      if (ready === 'clean') {
        if (needsLook(db, t)) continue;
        try { await hub.mergePr(pr.number, p.head); say(`stale:merge:${pr.number}:${p.head}`, `merged pull request ${pr.number}: it was green and clean with no run on its ticket`); }
        catch (e) { say(`stale:merge:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`, `pull request ${pr.number} is green and clean but did not merge: ${e?.message ?? e}`); }
        continue;
      }
      // Only cancelled checks (a cut run, not a fault of the change), no conflict, not behind main: the checks run again, no agent is needed.
      if (retry) {
        const key = `stale:rerun:${pr.number}:${p.head}:${window}`;
        if (!say(key, `pull request ${pr.number} has only cancelled checks and no run works on its ticket: the checks run again`)) continue; // once a window
        try { await hub.rerunFailed(pr.number); }
        catch (e) { say(`${key}:refused`, `pull request ${pr.number} has only cancelled checks but they did not start again: ${e?.message ?? e}`); }
        continue;
      }
      if (done) continue;
      const spent = p.checks?.cancelledAt && !p.conflicting && !p.behind && hub.rerunFailed;
      if (!say(`stale:restart:${pr.number}:${p.head}:${window}`, spent ? `pull request ${pr.number} still has only cancelled checks (for example an abandoned Mac job) after ${reruns} reruns on this head: the ticket starts again` : `pull request ${pr.number} is not ready to merge and no run works on its ticket: the ticket starts again`)) continue;
      db.addEvent({ key: `restart:${t.id}:${db.now()}`, source: 'stale-prs', type: 'restart', ticket: t.id,
        payload: { note: `Pull request ${pr.number} of this ticket has been open for over 30 minutes and is not ready to merge (${spent ? `its checks were cancelled again after ${reruns} reruns, for example a Mac job whose runner was lost` : 'red checks, a conflict or behind main'}). Finish it: fix it and merge it, or close it with the reason when main holds the work.` } });
    }
  }
  if (read.length) storePullCounts(db, read, { prefix, at: now() });
}

// A run that has waited for the checks of its pull request for afterMs, while GitHub already shows them ended (red, or green and clean): the message
// that would end its wait was missed (a dropped check.finished event), so one is stored for the head, once per head and window. The landing step then
// reads the pull request itself: failed goes back to the agent with the log, green and clean is landed. Checks that still run wake nothing.
async function wakeWaiting(db, hub, t, pr, afterMs, now) {
  const run = db.openRuns().find(r => r.ticket === t.id && landWait(db, r.id));
  const w = run && landWait(db, run.id);
  if (!w || now() - Number(w.began ?? now()) < afterMs || needsLook(db, t)) return;
  const p = await hub.pr(pr.number);
  if (!readiness(p) || !p.head) return;
  db.addEvent({ key: `stale:wake:${hub.slug ?? 'repository'}:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`, source: 'stale-prs', type: 'check.finished', ticket: t.id,
    payload: { repo: hub.slug, sha: p.head, branch: pr.head, prs: [pr.number], conclusion: readiness(p) === 'clean' ? 'success' : 'failure' } });
  db.addEntry({ ticket: t.id, kind: 'finding', key: `stale:wake:${pr.number}:${p.head}:${Math.floor(now() / afterMs)}`, body: { error: `pull request ${pr.number} has ended checks and its run still waits for them: the run is woken to read them` } });
}

// A stalled pull request no ticket holds: cancelled checks run again once a window; failed or in conflict, nothing can finish it, so it is closed.
// The finding is an alarm (no ticket carries it), once for each pull request, head and window.
async function answerOrphan(db, hub, pr, window) {
  const p = await hub.pr(pr.number);
  if (p?.state !== 'open') return;
  const cut = p.checks?.cancelledAt && !p.conflicting && !p.behind && hub.rerunFailed;
  const bad = p.conflicting || p.behind || p.checks?.failing?.length || p.unknown || p.refused;
  if (!cut && !bad) return;
  const key = `stale:orphan:${hub.slug ?? 'repository'}:${pr.number}:${p.head}:${cut ? window : 'close'}`;
  if (db.kv(key)) return;
  const reason = p.conflicting ? 'it conflicts with main' : p.behind ? 'it is behind main' : p.checks?.failing?.length ? 'it has failed checks' : 'GitHub refuses to merge it';
  db.kv(key, '1');
  if (cut) {
    db.alarm({ key: `stale:orphan:${pr.number}`, text: `pull request ${pr.number} has no ticket and only cancelled checks: the checks run again` });
    try { await hub.rerunFailed(pr.number); } catch (e) { db.alarm({ key: `stale:orphan:${pr.number}`, text: `pull request ${pr.number} has no ticket and its cancelled checks did not start again: ${e?.message ?? e}` }); }
    return;
  }
  if (!hub.closePr) return;
  db.alarm({ key: `stale:orphan:${pr.number}`, text: `pull request ${pr.number} has no ticket and ${reason}: it is closed` });
  await hub.closePr(pr.number, `Closed by Outcome Factory: no ticket holds this pull request and ${reason}, so nothing can finish it. The branch stays.`);
}
