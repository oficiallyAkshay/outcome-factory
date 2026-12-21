// A Done-when line's After row, a leaf like due.mjs (the kernel imports only leaves): no engine file is imported here.
//   After: <line key>[, <line key> ...]
// An After row orders the lines of an outcome and the app's graph draws it. A line with a proof waits for another line's proof by its
// proof-met trigger (src/proof-typed.mjs), never by an After row. Each reader returns data, or { reason } when its row cannot be read.
// How a prompt asks for an After row (the planner, the filing review, the review, the after audit): one text, so each writes what readAfter reads.
export const AFTER_FORM = 'A line that can only become true once other lines of the same outcome are true names them in an After row, one row under it: '
  + '`After: <key>[, <key> ...]`, where each key is the one in square brackets at the end of the line it names. Name only the lines it directly '
  + 'depends on, never itself, and never in a ring (a after b after a). A line that can become true on its own gets no After row. '
  + 'Example: the line "Card shows proof [card-shows-proof]" that needs "One shape in the API [one-shape-in]" gets `After: one-shape-in`.';
// An After row's text after `After:` read alone.
export const readAfterRow = row => readAfter(`After: ${Array.isArray(row) ? row.join(', ') : row ?? ''}`);
const KEY = /^[a-z0-9][a-z0-9-]*$/;

// The rows of one label in a line's text: each starts a line, after an optional list mark.
function rows(text, label) {
  const re = new RegExp(`^[ \\t]*(?:[-*][ \\t]+)?${label}:(.*)$`, 'gim');
  return [...String(text ?? '').matchAll(re)].map(m => m[1].trim());
}

function only(text, label) {
  const found = rows(text, label);
  if (found.length > 1) return { reason: `${found.length} ${label} rows; a line has at most one` };
  if (!found.length) return { none: true };
  if (!found[0]) return { reason: `the ${label} row is empty` };
  return { row: found[0] };
}

// The line's After row: the keys of the lines it depends on, { after: [] } with none, else { reason }.
export function readAfter(text) {
  const one = only(text, 'After');
  if (one.none) return { after: [] };
  if (one.reason) return one;
  const keys = one.row.split(/[\s,]+/).filter(Boolean).map(k => k.replace(/^\[(.*)\]$/, '$1'));
  const badKey = keys.find(k => !KEY.test(k));
  if (badKey) return { reason: `"${badKey}" is not a line key (lowercase letters, digits and dashes)` };
  const twice = keys.find((k, i) => keys.indexOf(k) !== i);
  if (twice) return { reason: `the After row names "${twice}" twice` };
  return { after: keys };
}

// The After rows of an outcome's lines ({ line, key, after }), checked as a set: a row that closes a cycle (a line after itself,
// or after a line that is after it) is refused as { reason } on each line in the cycle. The other lines are returned as they are.
export function checkAfter(lines) {
  const parents = k => { const a = lines.find(l => l.key === k)?.after; return Array.isArray(a) ? a : []; };
  // The path from a key back to itself along the After keys, or null when it has none.
  const loop = start => {
    const seen = new Set();
    const walk = path => {
      for (const p of parents(path.at(-1))) {
        if (p === start) return [...path, p];
        if (seen.has(p)) continue;
        seen.add(p);
        const found = walk([...path, p]);
        if (found) return found;
      }
      return null;
    };
    return walk([start]);
  };
  const loops = lines.map(l => (l.key && Array.isArray(l.after) ? loop(l.key) : null));
  return lines.map((l, i) => (loops[i] ? { ...l, after: { reason: `the After rows make a cycle: ${loops[i].join(' after ')}` } } : l));
}

// Why an After row `row` (the text after `After:`, or its keys) cannot go under line `line` of `lines` ({ line, key, after }), or
// null when it can: it must read, name only other lines of the outcome by their keys, and close no ring with the rows already there.
export function afterFault(lines, line, row) {
  const a = readAfterRow(row), me = lines.find(l => l.line === line);
  if (a.reason) return a.reason;
  if (!a.after.length) return 'the After row names no line';
  if (!me?.key) return `line ${line} has no key yet`;
  const keys = new Set(lines.map(l => l.key).filter(Boolean));
  const bad = a.after.find(k => k === me.key || !keys.has(k));
  if (bad) return bad === me.key ? 'the After row names its own line' : `"${bad}" is not the key of a line of this outcome`;
  const ring = checkAfter(lines.map(l => (l.line === line ? { ...l, after: a.after } : l))).find(l => l.line === line)?.after?.reason;
  return ring ?? null;
}

// The tree of an outcome's lines: each line with the line numbers of its parents (its After keys that name a line) and of its
// children. A line whose After row was refused has no parents and carries the reason.
export function lineTree(lines) {
  const num = new Map(lines.filter(l => l.key).map(l => [l.key, l.line]));
  const parentsOf = l => (Array.isArray(l.after) ? l.after.map(k => num.get(k)).filter(n => n != null) : []);
  return lines.map(l => ({
    line: l.line, key: l.key ?? null, text: l.text, parents: parentsOf(l),
    children: lines.filter(c => parentsOf(c).includes(l.line)).map(c => c.line),
    ...(l.after?.reason ? { reason: l.after.reason } : {}),
  }));
}
