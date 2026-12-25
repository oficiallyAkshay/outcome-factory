// Runs that wait for the same GitHub limit reset would all start in the same minute and spend the new hour at once (live, 2026-12-24:
// about 40 tickets waited for one reset). Each run goes on at the reset plus its own share of a window, the same share at each look.
import { createHash } from 'node:crypto';

export const SPREAD_MS = 10 * 60_000;
export const spreadAt = (retryAt, key, window = SPREAD_MS) => retryAt + Math.floor((createHash('sha256').update(String(key)).digest().readUInt32BE(0) / 2 ** 32) * window);

// The time a step held by `e` goes on: a wait for GitHub's limit (RateLimited, or a refusal that sets `github`) with its reset time is
// spread; any other retry time stands.
export const heldAt = (e, key, window) => (e?.retryAt && (e.rateLimited || e.github) ? spreadAt(e.retryAt, key, window) : e?.retryAt);
