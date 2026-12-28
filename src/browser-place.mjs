// A run that needs the signed-in browser and is placed on the other Mac gets its tab from the worker browser of that Mac, by the same code
// (src/receiver-browser.mjs). The engine only says which run it is, and takes back the lines that run wrote. The cookies of one Mac never go to the other.
import { runsFile } from './browser-cleanup.mjs';
import { appendKept } from './sign-in.mjs';

export const ENGINE_MAC = 'engine Mac', OTHER_MAC = 'other Mac'; // the names the engine gives the two places (src/sheets.mjs)
// The refusal of the receiver's browser (cell/receiver/index.mjs): a site signed out there, a keychain approval missing, the browser down.
export const BROWSER_REFUSED = /\bbrowser-(?:signed-out|keychain|down): /;

// The variable the job command turns into the `browser` field of the job (cell/client.mjs): only a run on the other Mac that needs the browser has one.
export const browserJobVars = ({ at, needs, run, ticket, body }) =>
  at === 'remote' && needs ? { OF_BROWSER_JOB: JSON.stringify({ run: String(run), ticket: ticket ?? null, body: String(body ?? ''), machine: OTHER_MAC }) } : {};

// The lines the other Mac sent back are written as they are in the engine's browser-runs.jsonl, with the machine and keys they carry (only the
// fields of a line, so nothing else a job answers is kept).
const FIELDS = ['at', 'run', 'ticket', 'app', 'opened', 'asked', 'tabsLeft', 'filesLeft', 'end', 'machine', 'keys'];
export function appendRunLines(stateDir, lines) {
  if (!stateDir || !Array.isArray(lines)) return;
  for (const l of lines) if (l && typeof l === 'object') appendKept(runsFile(stateDir), Object.fromEntries(FIELDS.filter(k => k in l).map(k => [k, l[k]])), 5000);
}
