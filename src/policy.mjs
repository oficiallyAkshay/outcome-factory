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
};

// The one resolved default policy: code that runs without a policy object reads this, never a literal of its own.
export const DEFAULT_POLICY = resolvePolicy(DEFAULT_LIMITS);

export function resolvePolicy(limits = {}) {
  const l = { ...DEFAULT_LIMITS, ...limits };
  return Object.freeze({
    claimTtl: l.claimTtlSeconds * 1000, outputCap: l.outputCap, resumes: l.resumes, transientTries: l.transientTries,
    recheck: l.recheckMinutes * 60_000, grace: l.graceSeconds * 1000, reviewRounds: l.reviewRounds, stepTimeout: l.stepTimeoutMinutes * 60_000,
  });
}
