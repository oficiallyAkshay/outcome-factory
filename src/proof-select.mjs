// The code reader of a typed proof source (owner, 2026-12-23: zero agent reads of a line code can read). A typed source carries a
// `select`: a selector code runs on what the source gives, never prose to interpret. Three forms, and `number` for a command:
//   number           the whole text is one number ("42", "-1.5", "87%")
//   field:<path>     the value at a dotted path of the JSON text (an array index is a number: workflow_runs.0.conclusion); a number is
//                    itself, a yes or no is 1 or 0; `field:<path>=<text>` is 1 when the value is that text, else 0
//   count:<path>     the length of the array at the path ("" or `count:` is the whole text)
//   match:<regex>    the number of lines of the text the pattern matches
// A proof's `items` (src/proof-typed.mjs) name what stands behind that number, from the same JSON text (selectItems).
// Pure. The selector's fault check lives in proof-typed.mjs (a leaf, which the database loads) and is re-exported here. The readers of each source type are in src/proof-code-read.mjs.

export { selectFault } from './proof-typed.mjs';

const pathOf = (json, path) => path.split('.').filter(Boolean).reduce((v, k) => (v == null ? undefined : v[k]), json);
const toNumber = v => (typeof v === 'boolean' ? Number(v) : typeof v === 'number' && Number.isFinite(v) ? v
  : typeof v === 'string' && /^-?\d+(?:\.\d+)?%?$/.test(v.trim()) ? Number(v.trim().replace('%', '')) : null);

// What a command printed, for the reason: its first line (cut), or that it printed nothing.
const shown = body => { const first = body.split('\n').map(l => l.trim()).find(Boolean); return first ? `"${first.slice(0, 80)}"${body.trim().includes('\n') ? ' and more lines' : ''}` : 'nothing'; };

export const ITEMS_MAX = 50, ITEM_NAME_MAX = 120, ITEM_URL_MAX = 500;

// The named items a proof's `items` find in the text its value came from: { items: [{ name, ok, url? }], itemsCut? }, at most
// ITEMS_MAX, itemsCut counting those left out (past the limit, or with no name). Null when the text holds no such list: a fault here
// never touches the value, so it never throws. An item passes when the value at `ok` is true, or, with `is`, equals that text.
export function selectItems(items, text) {
  try {
    const found = pathOf(JSON.parse(String(text ?? '')), items.path);
    if (!Array.isArray(found)) return null;
    const named = found.flatMap(item => {
      const name = pathOf(item, items.name);
      if (!['string', 'number'].includes(typeof name) || !String(name).trim()) return [];
      const v = pathOf(item, items.ok), url = items.url ? pathOf(item, items.url) : null;
      return [{ name: String(name).trim().slice(0, ITEM_NAME_MAX), ok: items.is === undefined ? v === true : v != null && String(v) === items.is,
        ...(typeof url === 'string' && url.length <= ITEM_URL_MAX && /^https?:\/\//i.test(url) ? { url } : {}) }];
    });
    if (found.length && !named.length) return null;
    // A list that is too long keeps what does not pass first: those are the ones still left.
    const kept = (named.length > ITEMS_MAX ? named.toSorted((a, b) => a.ok - b.ok) : named).slice(0, ITEMS_MAX), cut = found.length - kept.length;
    return { items: kept, ...(cut ? { itemsCut: cut } : {}) };
  } catch { return null; }
}

// The number a selector gives from a source's text; throws with the reason when the text does not hold it.
export function selectValue(select, text) {
  const [, kind, arg = ''] = /^(number|field|count|match)(?::([\s\S]*))?$/.exec(select ?? '') ?? [];
  const body = String(text ?? '');
  if (kind === 'number') { const n = toNumber(body.trim()); if (n === null) throw new Error(`the command printed anything but one number: ${shown(body)}`); return n; }
  if (kind === 'match') { const re = new RegExp(arg); return body.split('\n').filter(l => re.test(l)).length; }
  let json;
  try { json = JSON.parse(body); } catch { throw new Error(`the source did not give JSON, so ${select} cannot be read`); }
  if (kind === 'count') {
    const v = arg.trim() ? pathOf(json, arg.trim()) : json;
    if (!Array.isArray(v)) throw new Error(`${select}: ${arg.trim() || 'the text'} is not a list`);
    return v.length;
  }
  if (kind === 'field') {
    const eq = arg.indexOf('='), path = (eq < 0 ? arg : arg.slice(0, eq)).trim();
    // A ci-check source gives GitHub's run list ({ workflow_runs: [...] }): a path that starts at the run (`conclusion`) reads the newest run.
    let v = pathOf(json, path);
    if ((v === undefined || v === null) && Array.isArray(json?.workflow_runs)) v = pathOf(json.workflow_runs[0], path);
    if (v === undefined || v === null) throw new Error(`${select}: the source has no value at ${path}`);
    if (eq >= 0) return String(v) === arg.slice(eq + 1) ? 1 : 0;
    const n = toNumber(v);
    if (n === null) throw new Error(`${select}: the value at ${path} is not a number: use field:${path}=<text> for a yes or no`);
    return n;
  }
  throw new Error(`"${select}" is not a selector code can run`);
}

