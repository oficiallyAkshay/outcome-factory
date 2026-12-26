// A file of the run that a question names as evidence is read by the engine. A helper receipt that records a job which did not run
// (`is_error` true, or an empty `result`) shows nothing, so it is refused as evidence and the step gets the reason back.
import { readFileSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const NAMED = /[\w./-]+\.json\b/g;
const MAX = 1_000_000;

// The faults of the evidence files in `dir`: one line for each named receipt that failed or holds no result.
export function failedReceipts(dir, evidence) {
  if (!dir) return [];
  const root = resolve(dir), out = [];
  for (const name of new Set([].concat(evidence ?? []).flatMap(e => String(e).match(NAMED) ?? []))) {
    const file = resolve(root, name);
    if (file !== root && !file.startsWith(root + sep)) continue;
    let got;
    try { if (statSync(file).size > MAX) continue; got = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!got || typeof got !== 'object' || Array.isArray(got) || !('result' in got || 'is_error' in got)) continue;
    const empty = got.result == null || (typeof got.result === 'string' && !got.result.trim());
    if (got.is_error === true || empty) out.push(`${name} (${got.is_error === true ? 'the job failed' : 'it holds no result'}${got.exit_code != null ? `, exit ${got.exit_code}` : ''})`);
  }
  return out;
}

export const RECEIPT_BACK = (list, text) => `Your evidence names a receipt of a job that did not run: ${list.join('; ')}. A receipt with an error or an empty result shows nothing, so it is no evidence and the question did not reach the owner. Start the work with the built-in helper tool and name its result, or say in the question that no review ran. Your question was: ${text}`;
