// The tracker interface. Every tracker adapter gives these calls:
//   pull()                     -> events (ticket.upsert and note) for the engine to take in
//   comment(ticketId, body)    -> writes a comment on a ticket
//   create({ title, body, parent, blockers, job }) -> { id }: files a new ticket.
//     parent is a ticket id or null; blockers are ids of tickets that must finish first;
//     job names the runbook the new ticket runs.
//   push(db), tick(id, line, text), unblock(blocker, id), webhook(url, secret) are optional: the engine
//     calls them when present, so a tracker that has one must give a function.
export const TRACKER_CALLS = ['pull', 'comment', 'create'];
export const TRACKER_OPTIONAL_CALLS = ['push', 'tick', 'unblock', 'webhook'];

export function assertTracker(t) {
  const lacks = TRACKER_CALLS.filter(c => typeof t?.[c] !== 'function');
  if (lacks.length) throw new Error(`tracker lacks: ${lacks.join(', ')}`);
  const bad = TRACKER_OPTIONAL_CALLS.filter(c => t[c] != null && typeof t[c] !== 'function');
  if (bad.length) throw new Error(`tracker has a non-function: ${bad.join(', ')}`);
  return t;
}
