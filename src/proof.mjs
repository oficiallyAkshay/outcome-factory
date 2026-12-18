// A Done-when line's Proof and After rows, a leaf like due.mjs (the kernel imports only leaves): no engine file is imported here.
//   Proof: <Hold|Reach|Match|Happen> <=|!=|<|<=|>|>=> <number> [unit]; <N> <minutes|hours|days|weeks>; <source>; <trigger>
//   trigger: Clock daily HH:MM | Clock weekly <Weekday> HH:MM | Clock every <N> <minutes|hours|days> | Event <event-name>
//   After: <line key>[, <line key> ...]
// Each reader returns data, or { reason } when its row cannot be read. A line with no Proof row has no proof.
const MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const KINDS = ['Hold', 'Reach', 'Match', 'Happen'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const CMP = { '=': '=', '==': '=', '!=': '!=', '≠': '!=', '<': '<', '<=': '<=', '≤': '<=', '>': '>', '>=': '>=', '≥': '>=' };
const KEY = /^[a-z0-9][a-z0-9-]*$/;

const title = w => w[0].toUpperCase() + w.slice(1).toLowerCase();
const unitOf = w => { const u = /^(minute|hour|day|week)s?$/i.exec(w ?? ''); return u && u[1].toLowerCase(); };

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

function schedule(words) {
  const [head, ...rest] = words;
  const at = t => (/^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? '') ? t : null);
  if (/^daily$/i.test(head ?? '') && rest.length === 1 && at(rest[0])) return { every: 1, unit: 'day', at: rest[0], day: null };
  if (/^weekly$/i.test(head ?? '') && rest.length === 2 && DAYS.includes(title(rest[0])) && at(rest[1])) {
    return { every: 7, unit: 'day', at: rest[1], day: title(rest[0]) };
  }
  const n = Number(rest[0]), unit = unitOf(rest[1]);
  if (/^every$/i.test(head ?? '') && rest.length === 2 && Number.isInteger(n) && n > 0 && unit && unit !== 'week') {
    return { every: n, unit, at: null, day: null };
  }
  return null;
}

function trigger(part) {
  const [type, ...words] = part.split(/\s+/);
  if (/^clock$/i.test(type)) {
    const s = schedule(words);
    return s ? { type: 'Clock', schedule: s } : { reason: `the Clock schedule "${words.join(' ')}" is not "daily HH:MM", "weekly <weekday> HH:MM" or "every <N> <minutes|hours|days>"` };
  }
  if (/^event$/i.test(type)) {
    return words.length === 1 && /^[a-z0-9][a-z0-9._:-]*$/i.test(words[0]) ? { type: 'Event', event: words[0] }
      : { reason: `the Event trigger needs one event name, not "${words.join(' ')}"` };
  }
  return { reason: `the trigger "${part}" is neither Clock nor Event` };
}

// The line's Proof row: { proof: null } with none, { proof } when it reads, else { reason }.
export function readProof(text) {
  const one = only(text, 'Proof');
  if (one.none) return { proof: null };
  if (one.reason) return one;
  const parts = one.row.split(';').map(p => p.trim());
  if (parts.length !== 4) return { reason: `the Proof row has ${parts.length} parts; it needs 4 parts: measure; window; source; trigger` };
  const [measure, span, source, when] = parts;
  const m = /^(\S+)\s+(\S+)\s*(\S*)\s*(.*)$/.exec(measure);
  const kind = m && KINDS.find(k => k.toLowerCase() === m[1].toLowerCase());
  if (!kind) return { reason: `the kind "${m?.[1] ?? measure}" is not one of ${KINDS.join(', ')}` };
  const comparison = CMP[m[2]];
  if (!comparison) return { reason: `the comparison "${m[2]}" is not one of =, !=, <, <=, >, >=` };
  const number = m[3] === '' ? NaN : Number(m[3]);
  if (!Number.isFinite(number)) return { reason: `the number "${m[3]}" is not a number` };
  const w = /^(\d+)\s+(\S+)$/.exec(span), wUnit = unitOf(w?.[2]), count = Number(w?.[1]);
  if (!w || !wUnit || !(count > 0)) return { reason: `the window "${span}" is not "<N> <minutes|hours|days|weeks>" with N above 0` };
  if (!source) return { reason: 'the source is empty' };
  const t = trigger(when);
  if (t.reason) return t;
  return { proof: { kind, comparison, number, unit: m[4] || null, window: { count, unit: wUnit, ms: count * MS[wUnit] }, source, trigger: t } };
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
