// The code place of an error and its listed words: one leaf both the fault reports (src/faults.mjs) and the fault records
// (src/fault-record.mjs) read.
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWLIST } from './telemetry.mjs';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SOURCE = /^(?:src|bin|adapters)(?:\/[a-z0-9][a-z0-9_-]*)+\.m?js$/;
export const SYMBOL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/;
const ERROR_NAMES = ALLOWLIST.events.engine_fault.fields.error_name.values;
const ERROR_CODES = ALLOWLIST.events.engine_fault.fields.error_code.values;

/** The first frame of a stack that lies in our own source: { file, line, function? }, or {} when none does. */
export function codePlace(stack, { root = ROOT, skip = [] } = {}) {
  for (const l of String(stack ?? '').split('\n')) {
    const m = FRAME.exec(l);
    if (!m) continue;
    let p = m[2];
    if (p.startsWith('file://')) try { p = fileURLToPath(p); } catch { continue; }
    if (skip.includes(p)) continue;
    const file = relative(root, p).split(sep).join('/');
    if (!SOURCE.test(file)) continue;
    const fn = m[1]?.replace(/^(?:new |async )/, '').replace(/ \[as [^\]]*\]$/, '');
    return { file, line: Number(m[3]), ...(fn && fn.length <= 80 && SYMBOL.test(fn) ? { function: fn } : {}) };
  }
  return {};
}

/** The class and the Node code of an error, each as a listed word ("other" when not listed): never its message. */
export function errorKind(e) {
  if (!e || typeof e !== 'object') return {};
  const word = (v, list) => (list.includes(String(v).toLowerCase()) ? String(v).toLowerCase() : 'other');
  const name = word(e.name, ERROR_NAMES);
  return { error_name: name, ...(typeof e.code === 'string' ? { error_code: word(e.code, ERROR_CODES) } : {}) };
}

/** Where a thrown error came from: ours (a place of our code was found), none (nothing was thrown), outside (frames, none of ours)
 *  or unplaced (thrown, but no frame could be read). */
export function originOf(e, place = {}) {
  if (place.file) return 'ours';
  if (e == null || e === false) return 'none';
  return typeof e === 'object' && /^\s*at /m.test(String(e.stack ?? '')) ? 'outside' : 'unplaced';
}
