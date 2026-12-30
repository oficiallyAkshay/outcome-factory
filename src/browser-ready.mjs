// Whether a Mac may say it has the signed-in browser, which means it can start one for a job: Chrome for Testing is there and the newest cookie
// import did not need a missing keychain approval (the receiver's sheet also asks for the browser settings: cell/receiver/sheet.mjs). Each job
// starts its own browser and proves it, so the routine check of the shared one (src/browser-health.mjs) says nothing here: its faults and a closed
// or missing shared browser keep no job away. It reads the state files and changes nothing. { ok, why }: `why` names the first part that fails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { IMPORT_FILE } from './cookie-import.mjs';

const lastLine = file => { try { const l = readFileSync(file, 'utf8').split('\n').filter(Boolean).at(-1); return l ? JSON.parse(l) : null; } catch { return null; } };

export function browserReady({ stateDir, chrome = e => chromePath(e), env = process.env } = {}) {
  if (!stateDir) return { ok: false, why: 'no state folder is set for the worker browser' };
  if (!chrome(env)) return { ok: false, why: 'Chrome for Testing is not on this Mac' };
  const imp = lastLine(join(stateDir, IMPORT_FILE));
  if (!imp) return { ok: false, why: 'no import of the owner\'s cookies has run on this Mac yet' };
  if (imp.prompt) return { ok: false, why: 'the last import needed the keychain approval, which is missing on this Mac' };
  return { ok: true, why: null };
}
