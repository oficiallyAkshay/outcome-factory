// The engine's policy limits: one object, resolved once from the config's `limits` block, read by the controller,
// the job process and the code steps. A key the config leaves out keeps its default.
export const DEFAULT_LIMITS = {
  claimTtlSeconds: 60,     // a run's claim lasts this long unless its heartbeat renews it
  outputCap: 64 * 1024,    // the largest step output kept, in characters of JSON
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
  startFails: 5,           // a job that dies this many times before any step wrote fails its run
  cancelKillSeconds: 15,   // a job that has not stopped this long after a cancel is killed
  jobKillSeconds: 5,       // a job that sees a cancel by itself kills its group after this long
  callSeconds: 120,        // a tick's adapter call, a gh or git read, a worktree's fetch of the remote, and an agent interpret call end after this long
  pushSeconds: 300,        // a git push, a worktree's other git calls, and an agent reply to a note, end after this long
  killGraceSeconds: 5,     // a timed-out command gets SIGTERM, then SIGKILL after this long
  clockJumpSeconds: 5,     // a wall clock that runs this far ahead of the monotonic one holds claim reclaim for a ttl
  pullBackoffSeconds: 30,  // the base wait after a failed tracker pull; it doubles per failure in a row (config key pullBackoffSeconds wins)
  pullBackoffMaxMinutes: 15, // the longest such wait (config key pullBackoffMaxMinutes wins)
  webhookFallbackMinutes: 10, // with webhooks registered, the tracker pull runs once per this long (config key webhooks.fallbackMinutes wins)
};

// How many times a write to the tracker is tried before its failure is recorded on the ticket (the Linear push and the post of a question).
export const PUSH_TRIES = 3;
// The API's model-call deadline unless api.modelSeconds sets one: the route and the planner's own call (20 s shorter) both read it.
export const MODEL_MS = 200_000;

// The one resolved default policy: code that runs without a policy object reads this, never a literal of its own.
export const DEFAULT_POLICY = resolvePolicy(DEFAULT_LIMITS);

export function resolvePolicy(limits = {}) {
  const l = { ...DEFAULT_LIMITS, ...limits };
  return Object.freeze({
    claimTtl: l.claimTtlSeconds * 1000, outputCap: l.outputCap, resumes: l.resumes, transientTries: l.transientTries,
    recheck: l.recheckMinutes * 60_000, grace: l.graceSeconds * 1000, reviewRounds: l.reviewRounds, stepTimeout: l.stepTimeoutMinutes * 60_000,
    eventTries: l.eventTries, eventRetry: Object.freeze(l.eventRetrySeconds.map(s => s * 1000)), stepBackoff: l.stepBackoffSeconds * 1000,
    stepBackoffMax: l.stepBackoffMaxMinutes * 60_000, startFails: l.startFails, sweepLookback: l.sweepLookbackHours * 3600_000, cancelKill: l.cancelKillSeconds * 1000, jobKill: l.jobKillSeconds * 1000,
    callTimeout: l.callSeconds * 1000, pushTimeout: l.pushSeconds * 1000, killGrace: l.killGraceSeconds * 1000, clockJump: l.clockJumpSeconds * 1000,
    pullBackoff: l.pullBackoffSeconds * 1000, pullBackoffMax: l.pullBackoffMaxMinutes * 60_000, webhookFallback: l.webhookFallbackMinutes * 60_000,
  });
}
