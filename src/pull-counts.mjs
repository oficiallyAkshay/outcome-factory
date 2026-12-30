// How many pull requests the engine opened and merged since the install began, and how many are open now: `pull_requests` of
// GET /api/stats. Counts only, from what the engine already stores and the open lists the stale pass already reads
// (src/stale-prs.mjs), so it makes no GitHub call of its own. The pass stores them; the stats only read the stored numbers.

import { PROOF_TYPES } from './db.mjs';

// Each pull request once. Four records name one, and none holds them all: the record written when it was opened
// (src/pull-record.mjs), GitHub's merge event, the engine's own merge event, and the number a run holds. They meet on
// the ticket and the number, since the engine's event and a run's number name no repository.
export function openedAndMerged(db, prefix = 'of/') {
  const rows = sql => db.raw.prepare(sql).all();
  const opened = new Set(), merged = new Set(), recorded = new Map();
  const add = (ticket, repo, number, isMerged = false) => {
    const n = Number(number);
    if (!Number.isInteger(n) || n <= 0) return;
    const key = `${ticket ?? repo}#${n}`;
    opened.add(key);
    if (isMerged) merged.add(key);
  };
  for (const { value } of rows(`SELECT value FROM intake WHERE name >= 'pull:' AND name < 'pull;'`)) {
    const r = JSON.parse(value);
    recorded.set(`${r.repo}#${r.number}`, r.ticket);
    add(r.ticket, r.repo, r.number);
  }
  // The second test lets SQLite read its index of these event types: without it every event of the board is read, seconds of it.
  let first = 0; // when the engine first recorded a merge of its own
  for (const e of rows(`SELECT source, ticket, payload, at FROM events WHERE type = 'pr.merged' AND type IN (${PROOF_TYPES})`)) {
    if (e.source === 'engine' && !(first && first <= e.at)) first = e.at;
    const p = JSON.parse(e.payload), ours = recorded.get(`${p.repo}#${p.number}`);
    // GitHub tells of every pull request of a repository: the engine's are the recorded ones and those on its branches.
    if (e.source !== 'engine' && !ours && !p.branch?.startsWith(prefix)) continue;
    add(ours ?? e.ticket, p.repo, p.number, true);
  }
  // A run that ended before the engine kept merge records has no other trace of its merge: its done run counts. A later done run
  // does not, since a run also ends done when its pull request was closed and main already held the work.
  for (const r of rows(`SELECT r.ticket, r.state, r.ended, m.value number FROM runs r JOIN meta m ON m.key = 'pr:' || r.id`))
    add(r.ticket, null, r.number, r.state === 'done' && r.ended < first);
  return { opened: opened.size, merged: merged.size };
}

// The count reads every stored merge, tenths of a second on a large board, so a pass counts again only after an hour.
const AGAIN_MS = 3600_000, counted = new WeakMap();

// After a pass: `repos` are the repositories it reads. `open` is left out unless each of them has a count: a part of the sum
// would read as the whole. `opened` and `merged` never go down, whatever becomes of the records: the reader of the daily usage
// event keeps the highest number of an install.
export function storePullCounts(db, repos, { prefix = 'of/', at = Date.now() } = {}) {
  let last = counted.get(db);
  if (!last || at - last.at >= AGAIN_MS) counted.set(db, last = { at, counts: openedAndMerged(db, prefix) });
  const open = [...new Set(repos)].map(repo => db.kv(`openpulls:${repo}`)), was = storedPullCounts(db);
  const kept = k => Math.max(last.counts[k], was?.[k] ?? 0);
  db.kv('pullcounts', JSON.stringify({ opened: kept('opened'), merged: kept('merged'), ...(open.every(n => n !== null) && { open: open.reduce((a, n) => a + Number(n), 0) }) }));
}

export const storedPullCounts = db => JSON.parse(db.kv('pullcounts') ?? 'null');
