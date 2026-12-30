// Whether the reader thread (src/front-ticket.mjs) may send a kept sum at once while a newer one is worked out.
//
// A sum is data as of the moment its work began, and it lands `took` ms later. Its age was counted from the start, so a sum that takes over
// STALE_MS to work out (stats, cells, questions and runs on the live board take 1 to 2 s with 8 jobs writing) was already too old when it
// landed: no read ever met a recent one, each waited for a whole new sum and ran past the front's limit to the engine (live medians 1 to 2.2 s).
// Now a sum is recent for STALE_MS after it landed, plus the time its own work took (the next sum lands about then), and never when it is
// older than the front's newest save (`saved`, a change number).
export const STALE_MS = 1000;
export function recentSum(held, { now, saved = 0, staleMs = STALE_MS }) {
  if (!held) return false;
  const landed = held.done ?? held.at, took = Math.max(0, landed - held.at);
  return now - landed <= staleMs + took && Number(held.headers?.['x-change'] ?? 0) >= saved;
}
