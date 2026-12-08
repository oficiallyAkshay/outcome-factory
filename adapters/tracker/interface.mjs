// The tracker interface. Every tracker adapter gives these calls:
//   pull()                     -> events (ticket.upsert and note) for the engine to take in
//   comment(ticketId, body)    -> writes a comment on a ticket
//   create({ title, body, parent, blockers, job }) -> { id }: files a new ticket.
//     parent is a ticket id or null; blockers are ids of tickets that must finish first;
//     job names the runbook the new ticket runs.
import { CONTRACTS, assertAdapter } from '../contracts.mjs';

// The full contract (required and optional members) is in adapters/contracts.mjs.
export const TRACKER_CALLS = CONTRACTS.tracker.required;

export const assertTracker = t => assertAdapter('tracker', t);
