// The code reader of a typed proof source (owner, 2026-12-23: zero agent reads of a line code can read). A typed source carries a
// `select`: a selector code runs on what the source gives, never prose to interpret. Three forms, and `number` for a command:
//   number           the whole text is one number ("42", "-1.5", "87%")
//   field:<path>     the value at a dotted path of the JSON text (an array index is a number: workflow_runs.0.conclusion); a number is
//                    itself, a yes or no is 1 or 0; `field:<path>=<text>` is 1 when the value is that text, else 0
//   count:<path>     the length of the array at the path ("" or `count:` is the whole text)
//   match:<regex>    the number of lines of the text the pattern matches
// Pure: a leaf like proof-typed.mjs. The readers of each source type are in src/proof-code-read.mjs.

export const SELECT_HELP = 'give "select", a selector code can run: number (a command that prints one number), field:<path> (a JSON field; field:<path>=<text> is 1 when it equals the text), count:<path> (the length of a JSON list) or match:<regex> (the number of lines that match)';
export const NO_SELECT = new Set(['judged-text']);

// The fault of a selector for a source type, or null when code can run it.
export function selectFault(type, select) {
  if (NO_SELECT.has(type)) return null;
  if (typeof select !== 'string' || select.trim() === '') return `missing: ${SELECT_HELP}`;
  const [, kind, arg] = /^(number|field|count|match)(?::([\s\S]*))?$/.exec(select) ?? [];
  if (!kind) return `"${select}" is not a selector code can run: ${SELECT_HELP}`;
  if (kind === 'number' && arg !== undefined) return '"number" takes no argument';
  if (kind === 'number' && type !== 'command') return 'number reads a command that prints one number; give field, count or match';
  if (kind !== 'number' && arg === undefined) return `"${kind}" needs its argument, as ${kind}:<${kind === 'match' ? 'regex' : 'path'}>`;
  if (kind === 'field' && !arg.split('=')[0].trim()) return 'field names no path';
  if (kind === 'match') { try { new RegExp(arg); } catch { return `"${arg}" is not a regular expression`; } if (!arg) return 'match gives no pattern'; }
  return null;
}

const pathOf = (json, path) => path.split('.').filter(Boolean).reduce((v, k) => (v == null ? undefined : v[k]), json);
const toNumber = v => (typeof v === 'boolean' ? Number(v) : typeof v === 'number' && Number.isFinite(v) ? v
  : typeof v === 'string' && /^-?\d+(?:\.\d+)?%?$/.test(v.trim()) ? Number(v.trim().replace('%', '')) : null);

// The number a selector gives from a source's text; throws with the reason when the text does not hold it.
export function selectValue(select, text) {
  const [, kind, arg = ''] = /^(number|field|count|match)(?::([\s\S]*))?$/.exec(select ?? '') ?? [];
  const body = String(text ?? '');
  if (kind === 'number') { const n = toNumber(body.trim()); if (n === null) throw new Error('the command printed anything but one number'); return n; }
  if (kind === 'match') { const re = new RegExp(arg); return body.split('\n').filter(l => re.test(l)).length; }
  let json;
  try { json = JSON.parse(body); } catch { throw new Error(`the source did not give JSON, so ${select} cannot be read`); }
  if (kind === 'count') {
    const v = arg.trim() ? pathOf(json, arg.trim()) : json;
    if (!Array.isArray(v)) throw new Error(`${select}: ${arg.trim() || 'the text'} is not a list`);
    return v.length;
  }
  if (kind === 'field') {
    const eq = arg.indexOf('='), path = (eq < 0 ? arg : arg.slice(0, eq)).trim(), v = pathOf(json, path);
    if (v === undefined || v === null) throw new Error(`${select}: the source has no value at ${path}`);
    if (eq >= 0) return String(v) === arg.slice(eq + 1) ? 1 : 0;
    const n = toNumber(v);
    if (n === null) throw new Error(`${select}: the value at ${path} is not a number: use field:${path}=<text> for a yes or no`);
    return n;
  }
  throw new Error(`"${select}" is not a selector code can run`);
}

