// What an agent adapter must know of a landing step (src/landing.mjs has the rest). It imports nothing, so an adapter can read it.
export const CHECK = 'github.pr.merged';
// The later step that takes this step's work to main: the check of the landing, or the push of an older runbook. Null when none
// follows, so the step's work goes nowhere.
export const landsLater = (runbook, step) => {
  const at = runbook?.steps?.findIndex(s => s.id === step?.id) ?? -1;
  return runbook?.steps?.slice(at + 1).find(s => s.run === 'github.push' || s.until === CHECK) ?? null;
};
// The mark of a push the guard refused only for a protected path, beside the guard's settings (src/agent-push.mjs).
export const heldFile = settings => `${settings}.held`;
export const LAND_MARK = 'Land the work yourself, in this turn';
export const LAND_END = 'None of this is a question to the owner.';
// The least time of a step that lands its work.
export const LAND_LIMIT_MS = 2 * 60 * 60_000;
// A step that only lands what an earlier step built: its result is no build of its own. When that step (its `session`) ended while its
// checks still ran, it gave no result of the build (`landing`), so the landing step's result is the build's.
export const onlyLands = (step, outputs = {}) => step?.when === 'github.unlanded' && outputs?.[step.session]?.landing !== true;
