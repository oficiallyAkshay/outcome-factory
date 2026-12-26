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
export const LAND_MARK = 'Land the work yourself';
export const LAND_END = 'None of this is a question to the owner.';
// The least time of a step that lands its work.
export const LAND_LIMIT_MS = 2 * 60 * 60_000;
// A step that only lands what an earlier step built: its result is no build of its own. When that step (its `session`) ended while its
// checks still ran, it gave no result of the build (`landing`), so the landing step's result is the build's.
export const onlyLands = (step, outputs = {}) => step?.when === 'github.unlanded' && outputs?.[step.session]?.landing !== true;
// Step 3 of the landing text for an agent whose session goes on here later: it ends its turn, and the engine hears from GitHub.
const WAIT_HERE = `3. Do not wait for the checks and do not read them. After each push, and after each check you start again, end your turn at once with RESULT: {"status":"waiting","waitsFor":"${CHECK}","result":"<what you pushed>"}. The engine hears from GitHub when the checks end, starts you again in this session and says what they gave, also when the pull request is in conflict, merged or closed.`;
export const landHere = text => String(text).replace(/^3\. Wait for the checks yourself: .*$/gm, () => WAIT_HERE);
const LANDS = 'land:';
// Set once the work passed every look before the landing: from then on each start of the agent lands.
export const landNow = (db, run) => db.meta(`${LANDS}${run}`, '1');
export const mayLand = (db, run) => !!db.meta(`${LANDS}${run}`);
// A repository set up with another branch or remote than main and origin: the landing texts name those two, so this line comes after them.
export const landTo = (text, { base, remote } = {}) => ((base && base !== 'main') || (remote && remote !== 'origin')) && String(text).includes(LAND_MARK)
  ? `${text}\nIn this repository the work lands on the branch ${base ?? 'main'} of the remote ${remote ?? 'origin'}: use these wherever a step says main or origin, and give \`gh pr create\` the option \`--base ${base ?? 'main'}\`.` : text;
