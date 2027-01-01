// What an agent adapter must know of a landing step (src/landing.mjs has the rest). It imports nothing, so an adapter can read it.
export const CHECK = 'github.pr.merged';
// The later step that takes this step's work to main: the check of the landing, or the push of an older runbook. Null when none
// follows, so the step's work goes nowhere.
export const landsLater = (runbook, step) => {
  const at = runbook?.steps?.findIndex(s => s.id === step?.id) ?? -1;
  return runbook?.steps?.slice(at + 1).find(s => s.run === 'github.push' || s.until === CHECK) ?? null;
};
// A step of the design runbook before its build step writes a brief, a drawing, a review or a question, never the code that lands.
export const designsOnly = (runbook, step) => {
  if (runbook?.id !== 'design') return false;
  const at = runbook.steps?.findIndex(s => s.id === step?.id) ?? -1, build = runbook.steps?.findIndex(s => s.id === 'build') ?? -1;
  return at >= 0 && build >= 0 && at < build;
};
// The mark of a push the guard refused only for a protected path, beside the guard's settings (src/agent-push.mjs).
export const heldFile = settings => `${settings}.held`;
export const LAND_MARK = 'Land the work yourself';
export const LAND_END = 'None of this is a question to the owner.';
// A send-back keeps the landing text as it was that day. Each start puts today's in its place, so a new version reaches the work an older
// one sent back. Only the last copy of all the texts stays.
export const currentLanding = (texts, landing) => {
  if (!landing) return texts;
  const block = new RegExp(`${LAND_MARK}\\. (?:(?!${LAND_MARK}\\. )[\\s\\S])*?${LAND_END.replaceAll('.', '\\.')}`, 'g');
  let left = texts.reduce((n, t) => n + (String(t).match(block)?.length ?? 0), 0);
  return texts.map(t => String(t).replace(block, () => (--left ? '' : landing)));
};
// The least time of a step that lands its work.
export const LAND_LIMIT_MS = 2 * 60 * 60_000;
// A step that only lands what an earlier step built: its result is no build of its own. When that step (its `session`) ended while its
// checks still ran, it gave no result of the build (`landing`), so the landing step's result is the build's.
export const onlyLands = (step, outputs = {}) => step?.when === 'github.unlanded' && outputs?.[step.session]?.landing !== true;
const LANDS = 'land:';
// Set once the work passed every look before the landing: from then on each start of the agent lands.
export const landNow = (db, run) => db.meta(`${LANDS}${run}`, '1');
export const mayLand = (db, run) => !!db.meta(`${LANDS}${run}`);
// A repository set up with another branch or remote than main and origin: the landing texts name those two, so this line comes after them.
export const landTo = (text, { base, remote } = {}) => ((base && base !== 'main') || (remote && remote !== 'origin')) && String(text).includes(LAND_MARK)
  ? `${text}\nIn this repository the work lands on the branch ${base ?? 'main'} of the remote ${remote ?? 'origin'}: use these wherever a step says main or origin, and give \`gh pr create\` the option \`--base ${base ?? 'main'}\`.` : text;

// A repository with a Shipsheet settings file (.shipsheet/settings.json) takes the change file as the only form: the pull request body
// holds no Kind:, Title:, Note: or Picture: order. The body sentence of step 2 is swapped; a repository with no such file keeps the text.
const BODY_RULE = /Its body says in plain words what changed, and holds the line[\s\S]*?(?= When you made screenshots)/;
export const SHIPSHEET_BODY = 'Its body says in plain words what changed. This repository uses Shipsheet: commit a change file under `.shipsheet/changes/` in the same pull request (front matter of kind, title, note and picture, then the developer text), or, when the change touches only files listed in `.shipsheet/not-shipped`, no change file. The gate fails a pull request that changes another file and adds none, whatever its body says; the body holds no description lines for the kind or the note.';
export const shipsheetLanding = (text, shipsheet) => shipsheet && typeof text === 'string' ? text.replace(BODY_RULE, () => SHIPSHEET_BODY) : text;
