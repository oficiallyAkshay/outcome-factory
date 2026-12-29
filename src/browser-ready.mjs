// Whether a Mac may say it has the signed-in browser: Chrome for Testing is there, the newest import worked with no keychain prompt, and the
// routine check (src/browser-health.mjs) passed and holds the browser open. The receiver's sheet reads this (cell/receiver/sheet.mjs). It reads
// the same state files the engine's Mac writes and changes nothing. { ok, why }: `why` names the first part that fails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { closedFile, healthFile } from './browser-health.mjs';
import { IMPORT_FILE } from './cookie-import.mjs';

const json = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const lastLine = file => { try { const l = readFileSync(file, 'utf8').split('\n').filter(Boolean).at(-1); return l ? JSON.parse(l) : null; } catch { return null; } };

export function browserReady({ stateDir, chrome = e => chromePath(e), env = process.env } = {}) {
  if (!stateDir) return { ok: false, why: 'no state folder is set for the worker browser' };
  if (!chrome(env)) return { ok: false, why: 'Chrome for Testing is not on this Mac' };
  const imp = lastLine(join(stateDir, IMPORT_FILE));
  if (!imp) return { ok: false, why: 'no import of the owner\'s cookies has run on this Mac yet' };
  if (!imp.ok) return { ok: false, why: 'the last import of the owner\'s cookies failed' };
  if (imp.prompt) return { ok: false, why: 'the last import needed the keychain approval, which is missing on this Mac' };
  const health = json(healthFile(stateDir));
  if (!health) return { ok: false, why: 'the routine check of the browser has not run on this Mac yet' };
  const closed = json(closedFile(stateDir))?.why;
  if (closed) return { ok: false, why: `the last check did not pass: ${closed}` };
  if ((health.prev ?? []).length) return { ok: false, why: `the last check did not pass: ${health.prev.join(', ')}` };
  return { ok: true, why: null };
}
