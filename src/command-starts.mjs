// How many `gh` commands the engine starts a minute, and which part asks (a leaf: it imports nothing). The engine starts about 110 a
// minute and nobody knew which part asks (2026-12-30). adapters/exec.mjs calls noteStart at each start; the caller is the first frame of
// the stack (the async frames of an awaited chain included) that is not the plumbing every command passes through.
const PLUMBING = /(?:^|\/)(?:exec|command-starts|group-track|github-kernel|github-kernel-socket|github-write|github-process|github-poll|outbound|refused-call|limiter|kept-reads|github|poolshark)\.mjs$|node:internal|\/node_modules\//;
const KEEP_MINUTES = 60;
const minutes = new Map(); // the minute (ms since the epoch / 60000) -> Map of "command caller" -> starts

// The caller named in a stack text: "file.mjs:functionName", or "unknown" when every frame is plumbing.
export function callerIn(stack) {
  for (const line of String(stack ?? '').split('\n').slice(1)) {
    const m = line.match(/^\s*at (?:async )?(?:(.*?) \()?(?:file:\/\/)?([^()\s]+?):(\d+):\d+\)?\s*$/);
    if (!m || PLUMBING.test(m[2])) continue;
    return `${m[2].split('/').slice(-1)[0]}:${m[1]?.replace(/^(?:async |Object\.|Array\.)/, '') || '(top level)'}`;
  }
  return 'unknown';
}

function stackNow() {
  const was = Error.stackTraceLimit; Error.stackTraceLimit = 40;
  try { return new Error().stack; } finally { Error.stackTraceLimit = was; }
}

// Counts one start of `cmd`. Only `gh` is counted: every other command is a start the machine makes anyway.
export function noteStart(cmd, now = Date.now(), stack = null) {
  if (cmd !== 'gh') return;
  const minute = Math.floor(now / 60_000), caller = callerIn(stack ?? stackNow());
  const m = minutes.get(minute) ?? minutes.set(minute, new Map()).get(minute);
  m.set(caller, (m.get(caller) ?? 0) + 1);
  for (const k of minutes.keys()) if (k < minute - KEEP_MINUTES) minutes.delete(k);
}

// The starts of the last `last` whole minutes: the total a minute on average, and each caller with its count, the largest first.
export function startsByCaller(last = 5, now = Date.now()) {
  const to = Math.floor(now / 60_000), by = new Map();
  let total = 0;
  for (let k = to - last; k < to; k++) for (const [c, n] of minutes.get(k) ?? []) { by.set(c, (by.get(c) ?? 0) + n); total += n; }
  return { minutes: last, total, perMinute: Math.round(total / last * 10) / 10, callers: [...by].map(([caller, n]) => ({ caller, n })).sort((a, b) => b.n - a.n) };
}

export const startsLine = s => `gh commands started: ${s.perMinute} a minute over ${s.minutes} minutes; by caller: ${s.callers.slice(0, 6).map(c => `${c.caller} ${c.n}`).join(', ') || 'none'}`;
export const resetStarts = () => minutes.clear();
