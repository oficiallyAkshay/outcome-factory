// A run that needs the signed-in browser and is placed on the other Mac gets its tab from the worker browser of that Mac, by the same code
// (src/receiver-browser.mjs). The engine only says which run it is, and takes back the lines that run wrote. The cookies of one Mac never go to the other.
import { runsFile, hasMeasured } from './browser-cleanup.mjs';
import { readFileSync } from 'node:fs';
import { appendKept } from './sign-in.mjs';
import { appsOf, startsFile } from './signed-in-browser.mjs';

export const ENGINE_MAC = 'engine Mac', OTHER_MAC = 'other Mac'; // the names the engine gives the two places (src/sheets.mjs)
// The refusal of the receiver's browser (cell/receiver/index.mjs): a site signed out there, a keychain approval missing, the browser down.
export const BROWSER_REFUSED = /\bbrowser-(?:signed-out|keychain|down): /;

// `far`: the run is placed on the other machine (adapters/hosts.mjs isFar; this file stays free of the registry, which the installed browser module has no files for).
// The variable the job command turns into the `browser` field of the job (cell/client.mjs): only a run that goes away and needs the browser has one.
// The other Mac starts its own browser for it; a Railway cell holds none and refuses the job before its checkout.
// `apps`: the settings of the apps the ticket names, as this engine holds them, so an app that Mac's own settings lack is checked and opened
// there like any other (an unknown app was once left out with no word, and the step found a sign-in page).
export const browserJobVars = ({ far, needs, run, ticket, body, apps }) => {
  if (!far || !needs) return {};
  const named = Object.fromEntries(appsOf(body).filter(a => apps?.[a]).map(a => [a, apps[a]]));
  return { OF_BROWSER_JOB: JSON.stringify({ run: String(run), ticket: ticket ?? null, body: String(body ?? ''), machine: OTHER_MAC, ...(Object.keys(named).length && { apps: named }) }) };
};

// The lines the other Mac sent back are written as they are in the engine's browser-runs.jsonl, with the machine and keys they carry (only the
// fields of a line, so nothing else a job answers is kept).
const FIELDS = ['at', 'run', 'ticket', 'app', 'opened', 'asked', 'tabsLeft', 'filesLeft', 'end', 'machine', 'keys'];
export function appendRunLines(stateDir, lines) {
  if (!stateDir || !Array.isArray(lines)) return;
  for (const l of lines) {
    if (!l || typeof l !== 'object') continue;
    if (l.look) appendLook(stateDir, l);
    else if (!hasMeasured(runsFile(stateDir), l.run, l.app)) appendKept(runsFile(stateDir), Object.fromEntries(FIELDS.filter(k => k in l).map(k => [k, l[k]])), 5000);
  }
}

// The start lines (and the run-end looks) a job wrote in the other Mac's browser-starts.jsonl, marked `look: true`, with the id of the run.
const LOOK_FIELDS = ['at', 'machine', 'id', 'when', 'quiet', 'why', 'checks', 'guard', 'route', 'owned'];
export function looksOfRun(stateDir, run) {
  try {
    return readFileSync(startsFile({ stateDir }), 'utf8').split('\n').filter(Boolean).map(x => JSON.parse(x)).filter(l => l && l.id === run).map(l => ({ ...l, look: true }));
  } catch { return []; }
}
// A line is written once: a job answer that is read again never doubles it (same time, machine, run and kind of look).
function appendLook(stateDir, l) {
  const file = startsFile({ stateDir }), same = x => x.at === l.at && x.machine === l.machine && x.id === l.id && x.when === l.when;
  try { if (readFileSync(file, 'utf8').split('\n').filter(Boolean).some(x => { try { return same(JSON.parse(x)); } catch { return false; } })) return; } catch { /* no file yet */ }
  appendKept(file, Object.fromEntries(LOOK_FIELDS.filter(k => k in l).map(k => [k, l[k]])), 1000);
}
