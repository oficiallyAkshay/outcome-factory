// The engine's policy limits: one object, resolved once from the config's `limits` block, read by the controller,
// the job process and the code steps. A key the config leaves out keeps its default.
export const DEFAULT_LIMITS = {
  claimTtlSeconds: 60,     // a run's claim lasts this long unless its heartbeat renews it
  outputCap: 64 * 1024,    // an agent's answer longer than this, in characters of JSON, has its long texts cut (src/runner.mjs, capOutput)
  resumes: 3,              // how many times a step cut off by a crash is tried again, on top of its own retries
  transientTries: 6,       // how many short faults in a row a step waits out before it fails
  recheckMinutes: 10,      // a wait that no event woke is checked again after this long
  graceSeconds: 30,        // a shutdown lets running steps finish for this long
  reviewRounds: 3,         // review rounds that may write work before an outcome asks its owner
  stepTimeoutMinutes: 30,  // a code step's process is killed after this long (a step's own `timeout` wins)
  eventTries: 5,           // an event whose handling throws is tried this many times, then recorded and marked handled
  eventRetrySeconds: [5, 30, 120, 600], // the wait before each next try of a failed event; the last value repeats
  stepBackoffSeconds: 15,  // the wait after a step's first short fault; it doubles with each fault in a row
  stepBackoffMaxMinutes: 15, // the longest such wait
  sweepLookbackHours: 24,  // the first sweep of an engine that never swept looks back this far for runs that ended outside their job
  startFails: 5,           // a job that dies this many times before any step wrote files an engine fix (asks the owner only with no place to file it)
  unknownTries: 3,         // a break with no cause found runs its step again this many times, each after a longer wait, then files an engine fix
  cancelKillSeconds: 15,   // a job that has not stopped this long after a cancel is killed
  jobKillSeconds: 5,       // a job that sees a cancel by itself kills its group after this long
  callSeconds: 120,        // a tick's adapter call, a gh or git read, a worktree's fetch of the remote, and an agent interpret call end after this long
  pushSeconds: 300,        // a git push, a worktree's other git calls, and an agent reply to a note, end after this long
  killGraceSeconds: 5,     // a timed-out command gets SIGTERM, then SIGKILL after this long
  clockJumpSeconds: 5,     // a wall clock that runs this far ahead of the monotonic one holds claim reclaim for a ttl
  watchFloorMinutes: 15,   // a watched outcome is looked at again no sooner than this after its last look (src/watch.mjs)
  watchCeilingMinutes: 1440, // and no later than this, unless its date comes first
  watchEarlySeconds: 120,  // a watch look may start this long before its next look, so a late start never makes a gap longer than the interval
  watchLooks: 12,          // at most this many watch looks per outcome in a day; the look at the date is not counted
  watchDays: 30,           // "Watch 30 more days": the owner's answer at a line's date moves it this many days out
  fixReleaseHours: 24,     // a watch's merged fix that no release holds this long after its merge comes back to the owner
  faultQuietHours: 24,     // an engine fault fix is confirmed this long after the broken step passed on a version that holds it (src/fault-watch.mjs)
  faultCleanPasses: 5,     // an engine fault fix is also confirmed after this many passes of the broken step in a row, on any ticket, with no repeat of the fault (src/fault-watch.mjs)
  faultUnconfirmedDays: 7, // a fault fix whose broken step does not run in this many days after its merge ends unconfirmed
  idleWaitSeconds: 120,    // a run that waited for a slot this long while a place that is up has a free slot counts toward the idle-wait alarm (src/idle-wait.mjs)
  fixStopHours: 72,        // a fault not seen on its fix's version or a later one this long after that version came is confirmed stopped
};

// How many times a write to the tracker is tried before its failure is recorded on the ticket (the Linear push and the post of a question).
export const PUSH_TRIES = 3;
// The API's model-call deadline unless api.modelSeconds sets one: the route and the planner's own call (20 s shorter) both read it.
export const MODEL_MS = 200_000;

// Every limit, with its unit taken off the name and turned into milliseconds; a count passes as it is.
const UNIT = { Seconds: 1000, Minutes: 60_000, Hours: 3600_000 };
const RENAME = { call: 'callTimeout', push: 'pushTimeout' };

// The one resolved default policy: code that runs without a policy object reads this, never a literal of its own.
export const DEFAULT_POLICY = resolvePolicy(DEFAULT_LIMITS);

export function resolvePolicy(limits = {}) {
  const out = {};
  for (const [key, value] of Object.entries({ ...DEFAULT_LIMITS, ...limits })) {
    const [, name, unit] = /^(.+?)(Seconds|Minutes|Hours)?$/.exec(key);
    const ms = x => (unit ? x * UNIT[unit] : x);
    out[RENAME[name] ?? name] = Array.isArray(value) ? Object.freeze(value.map(ms)) : ms(value);
  }
  return Object.freeze(out);
}
