// A Done-when line's Proof and After rows and its proof state, a leaf like due.mjs (the kernel imports only leaves): no engine file is imported here.
//   Proof: <Happen|Reach> <=|!=|<|<=|>|>=> <number> [unit]; <source>; <trigger>[; Why: <reason>]
//   Proof: <Hold|Match> <=|!=|<|<=|>|>=> <number> [unit]; <N> <minutes|hours|days|weeks>; <source>; <trigger>[; Why: <reason>]
//   trigger: Clock daily HH:MM | Clock weekly <Weekday> HH:MM | Clock every <N> <minutes|hours|days> | Event <event-name>
//   After: <line key>[, <line key> ...]
// Each reader returns data, or { reason } when its row cannot be read. A line with no Proof row has no proof. A Happen or Reach row
// written before it lost its window (owner, 2026-12-19) still reads, with no window.
// How a prompt asks for a Proof row (the planner, the review, the proof audit): one text, so each writes what readProof reads.
// The four rules (owner, 2026-12-19: checks too sparse and windows too long stretch every timeline): Happen and Reach have no
// deadline; Hold and Match keep a window only as long as the claim needs, at most 3 days unless the row gives a reason; the check runs
// as often as the evidence can change; an Event trigger is preferred when the source announces the change.
export const PROOF_FORM = 'A Proof row is one row under its line. Happen and Reach have no deadline: '
  + '`Proof: <Happen|Reach> <comparison> <number> [unit]; <source>; <trigger>`, met the first time a reading shows it. '
  + 'Hold and Match keep a duration: `Proof: <Hold|Match> <comparison> <number> [unit]; <N> <minutes|hours|days>; <source>; <trigger>`. '
  + 'The kind is Happen (one reading shows it happened: `>= 1`), Reach (one reading reaches the target), '
  + 'Hold (the target holds on every reading across the window) or Match (a read value equals the target across the window). The comparison is one of =, !=, <, <=, >, >=. '
  + 'The window of a Hold or Match row is only as long as the claim needs, at most 3 days. '
  + 'The source is where a reader looks, and what produces it (see below). The trigger is `Clock every <N> <minutes|hours|days>`, `Clock daily HH:MM`, '
  + '`Clock weekly <Weekday> HH:MM` or `Event <event-name>`. Check as often as the evidence can change: every few minutes for runs, merges and reports '
  + '(`Clock every 5 minutes`), every few hours for metrics (at most `Clock every 6 hours`), never daily by default. '
  + 'Prefer `Event <event-name>` when the source announces the change (a merge, a release, a run ending). '
  + 'A Hold or Match window over 3 days, or a Clock check less often than every 6 hours, needs its reason as a last part, `; Why: <reason>`: a row without one is refused. '
  + 'Examples: `Proof: Happen >= 1 before-and-after report; the report ABC-12 posts on this outcome; Clock every 5 minutes`, '
  + '`Proof: Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours`. '
  + 'The source names what produces the evidence: the ticket that must produce it, by its id (that ticket\'s own Done-when line says it does), '
  + 'or a source the engine reads itself (a pull request, CI, a metric, a page, or a file or command on a named machine, such as "free space in the run log on the dev Mac"). '
  + 'A report or comment on the outcome that no ticket is told to post is produced by nothing, and the row is refused.';
// What produces a proof's evidence (owner, 2026-12-19: "Why/how would the engine run a before-and-after report? This won't ever be
// met that way."). The source names a ticket that must produce it, by its id (that ticket's own Done-when says it does), or a source
// the engine reads itself: a pull request, CI, a metric, a page, or a file or command on a named machine. A report or comment someone
// posts on the outcome, with no ticket named to post it, is produced by nothing.
export const TICKET_ID = /\b(?!(?:UTF|SHA|ISO|RFC|ES|MD|CVE|TLS|HTTP)-)[A-Z][A-Z0-9]{1,9}-\d+\b/; // a standard's number is no ticket
const PRODUCED_BY = new RegExp(`\\bproduced by (${TICKET_ID.source})`, 'g');
// Evidence someone posts on the outcome itself: only a named ticket produces it.
const POSTED = /\b(?:on|to|in|under)\s+(?:this|the)\s+(?:outcome|ticket|issue|card|line)\b|\bcomments?\b/i;
// Sources the engine reads by itself, and the local ones among them, which also name the machine they are read on.
const REMOTE = /https?:\/\/|\b(?:pull requests?|PRs?|commits?|merges?|merged|branch(?:es)?|CI|checks?|workflows?|GitHub|Actions|builds?|releases?|npm|registry|metrics?|PostHog|analytics|dashboards?|telemetry|uptime|pages?|site|URL|API|endpoints?|board|tracker|queue|engine|test suite|stars|clones|downloads|views)\b/i;
const LOCAL = /\b(?:files?|logs?|history|commands?|scripts?|database|tables?|query)\b|`[^`]+`|(?:^|\s)~?\/[\w.-]/i;
// A command's run, output, status or reply on a named machine is read there too (live, 2026-12-19: "read_state cswap_list run on the
// production Mac" was asked about as produced by nothing).
const RUN_ON = /\b(?:runs?|outputs?|status|repl(?:y|ies))\s+on\s+(?:the\s+|a\s+)?[\w.-]+/i;
const MACHINE = /\bon\s+(?:the\s+|a\s+)?[\w.-]+/i;
// Why a read proof ({ source }) has no producer, or null when it names one: the one rule the filing check, the review's filing and the
// proof audit all read a source by. ticketOf (optional): the engine's ticket by id, so a named ticket the engine does not know, or one
// that ended, is refused too. machines (optional, the config's filing.machines): the machines the engine reads, so a file or command
// read on any other machine is refused with its fix (none set: every named machine is read).
export function producerFault(proof, { ticketOf, machines } = {}) {
  // A row the producer pass filled names its producer last (", produced by <id>"): that id is the one read, not the first the source names.
  const source = String(proof?.source ?? '').trim(), id = [...source.matchAll(PRODUCED_BY)].at(-1)?.[1] ?? source.match(TICKET_ID)?.[0];
  if (id) {
    const t = ticketOf ? ticketOf(id) : undefined;
    if (ticketOf && !t) return `the source names ${id}, a ticket the engine does not know: name the open ticket that produces this evidence`;
    if (t && (['done', 'stopped'].includes(t.stage) || ['closed', 'cancelled'].includes(t.intent))) return `the source names ${id}, which has ended: name an open ticket that produces this evidence, or a source the engine reads itself`;
    return null;
  }
  const add = 'name the ticket that must produce it (its id, with that duty in its own Done-when), or a source the engine reads itself (a pull request, CI, a metric, or a file or command on a named machine)';
  if (POSTED.test(source)) return `the source "${source}" is posted on the outcome, and no ticket is named to post it: ${add}`;
  if (REMOTE.test(source)) return null;
  if (RUN_ON.test(source) || (LOCAL.test(source) && MACHINE.test(source))) return unread(source, machines);
  if (LOCAL.test(source)) return `the source "${source}" names a file or command but not the machine it is read on: say where, such as "on the dev Mac"`;
  return `the source "${source}" names nothing that produces its evidence: ${add}`;
}
// A source read on a machine not in machines: the machine it names (the words after its last "on"), and the fix.
function unread(source, machines) {
  const known = (machines ?? []).filter(Boolean), low = source.toLowerCase();
  if (!known.length || known.some(m => low.includes(m.toLowerCase()))) return null;
  const at = /^.*\bon\s+(.+)$/is.exec(source)?.[1].trim() ?? source;
  return `the source "${source}" is read on ${at}, a machine the engine cannot read: read it on the ${known[0]}, or name the ticket that copies it there`;
}
// When a line needs one, in the same words for each prompt.
export const NEEDS_PROOF = 'A line needs a Proof row when merged code alone cannot prove it: a count that grows, a value read from a live system, '
  + 'a thing a person or time must do, or a state that must keep holding after the merge. A line a merged change shows by itself (a test, a file, a screen it adds) needs none. '
  + 'A proof closes as soon as its evidence exists: Happen and Reach have no deadline, Hold and Match hold at most 3 days, and the check runs as often as the evidence can change.';
// How a prompt asks for an After row (the planner, the filing review, the review, the after audit): one text, so each writes what readAfter reads.
export const AFTER_FORM = 'A line that can only become true once other lines of the same outcome are true names them in an After row, one row under it: '
  + '`After: <key>[, <key> ...]`, where each key is the one in square brackets at the end of the line it names. Name only the lines it directly '
  + 'depends on, never itself, and never in a ring (a after b after a). A line that can become true on its own gets no After row. '
  + 'Example: the line "Card shows proof [card-shows-proof]" that needs "One shape in the API [one-shape-in]" gets `After: one-shape-in`.';
// An After row's text after `After:` read alone.
export const readAfterRow = row => readAfter(`After: ${Array.isArray(row) ? row.join(', ') : row ?? ''}`);
// A Proof row's text after `Proof:` read alone.
export const readRow = row => readProof(`Proof: ${row ?? ''}`);
const MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
const KINDS = ['Hold', 'Reach', 'Match', 'Happen'], ONCE = ['Happen', 'Reach'];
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
  const w = parts.findIndex(p => /^why:/i.test(p)), why = w > 0 ? parts.splice(w).join('; ').replace(/^why:\s*/i, '').trim() : null;
  if (why === '') return { reason: 'the Why part is empty: give the reason after "Why:"' };
  const m = /^(\S+)\s+(\S+)\s*(\S*)\s*(.*)$/.exec(parts[0]);
  const kind = m && KINDS.find(k => k.toLowerCase() === m[1].toLowerCase()), once = ONCE.includes(kind);
  if (!kind && (parts.length === 3 || parts.length === 4)) return { reason: `the kind "${m?.[1] ?? parts[0]}" is not one of ${KINDS.join(', ')}` };
  if (parts.length !== 4 && !(once && parts.length === 3)) {
    return { reason: `the Proof row has ${parts.length} parts; it needs ${once ? '3 parts: measure; source; trigger' : '4 parts: measure; window; source; trigger'}` };
  }
  const [span, source, when] = parts.length === 4 ? parts.slice(1) : [null, ...parts.slice(1)];
  const comparison = CMP[m[2]];
  if (!comparison) return { reason: `the comparison "${m[2]}" is not one of =, !=, <, <=, >, >=` };
  const number = m[3] === '' ? NaN : Number(m[3]);
  if (!Number.isFinite(number)) return { reason: `the number "${m[3]}" is not a number` };
  const sw = /^(\d+)\s+(\S+)$/.exec(span ?? ''), wUnit = unitOf(sw?.[2]), count = Number(sw?.[1]);
  if (span !== null && (!sw || !wUnit || !(count > 0))) return { reason: `the window "${span}" is not "<N> <minutes|hours|days|weeks>" with N above 0` };
  if (!source) return { reason: 'the source is empty' };
  const t = trigger(when);
  if (t.reason) return t;
  // A Happen or Reach line has no deadline: a window an older row gives is read and dropped.
  const window = once ? null : { count, unit: wUnit, ms: count * MS[wUnit] };
  return { proof: { kind, comparison, number, unit: m[4] || null, window, source, trigger: t, ...(why ? { why } : {}) } };
}

// What a proof's readings are counted against: its kind, target and source. A new window, trigger or reason keeps the readings.
export const measureOf = p => (p && !p.reason ? { kind: p.kind, comparison: p.comparison, number: p.number, unit: p.unit, source: p.source } : p);

// Short checks (owner, 2026-12-19). Why a read proof breaks them with no `Why:` reason, or null: a Hold or Match window over 3 days,
// or a Clock check less often than every 6 hours. An Event line is checked when its event comes.
export const LONG_WINDOW_MS = 3 * MS.day, SPARSE_MS = 6 * MS.hour;
const periodOf = t => (t?.type === 'Clock' ? t.schedule.every * MS[t.schedule.unit] : null);
export function cadenceFault(proof) {
  if (!proof || proof.reason || proof.why) return null;
  const add = 'or give the reason as a last part "; Why: <reason>"';
  if (proof.window && proof.window.ms > LONG_WINDOW_MS) return `the window "${proof.window.count} ${proof.window.unit}s" is over 3 days: hold it only as long as the claim needs, ${add}`;
  if (periodOf(proof.trigger) > SPARSE_MS) return `the check runs less often than every 6 hours: check as often as the evidence can change, ${add}`;
  return null;
}
// A row (the text after `Proof:`) rewritten by the four rules, or null when it keeps them or gives its reason: a Happen or Reach row
// loses its window, a Hold or Match window over 3 days becomes 3 days, and a Clock check less often than every 6 hours runs every
// 5 minutes (Happen, Reach: one reading closes it) or every 6 hours (Hold, Match: readings across the window).
export function shortRow(row) {
  const { proof } = readRow(row);
  if (!proof || proof.why) return null;
  const parts = String(row).split(';').map(x => x.trim()), measure = parts[0], when = parts.at(-1);
  const span = proof.window ? (proof.window.ms > LONG_WINDOW_MS ? '3 days' : parts[1]) : null;
  const check = periodOf(proof.trigger) > SPARSE_MS ? (proof.window ? 'Clock every 6 hours' : 'Clock every 5 minutes') : when;
  const next = [measure, span, parts.at(-2), check].filter(x => x !== null).join('; ');
  return next === parts.join('; ') ? null : next;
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

// A proof line's state from its spec, its check-ins (db.checkIns: { value, made, unread? }) and the time now. Pure: it reads only
// these, so nothing a review answers (a line result of met included) can move it. Returns { state, count, needed, reason }, where
// state is one of STATES; null for a line with no proof. Options: since (when counting began, such as the merge: the clock for late
// before any reading), checking (a review reads the proof now), paused (the engine is paused: nothing is late), grace (ms after a
// check's time before it is late; by default graceOf its period), resumed (when the engine last came out of a pause: a Clock line's gap counts from
// there at the earliest). A late result also gives `gap`: when its gap began (the last read sample, else since; for an Event line,
// the unread sample), the key the owner is asked once by.
//   Hold, Match: the target holds on consecutive readings that cover the window (Clock: window / period readings; Event: the run's
//     first and last readings at least the window apart). A miss after the target held once fails the line and restarts the count;
//     a miss before it ever held (the thing is not shipped yet) is not yet held, never failed.
//   Reach, Happen: one reading past the target, or that shows it occurred. They have no deadline and never fail.
// An unread sample (or one with no number) is a missing reading: it counts toward late, never toward failed. A skipped one (its work
// stream is paused) counts neither way, and resets the late clock. A Clock line is late
// when no read sample came within its period plus grace (it came when a look last returned it, `got`, not when its proof was made); an Event line is late when its newest sample is unread. Met stays met.
export const STATES = ['needs proof', 'checking', 'met', 'failed', 'late'];
// The grace after a Clock check's time before the line is late: a share of its period, at most GRACE_MS (owner, 2026-12-19: a line
// checked every 5 minutes is late after 6 minutes, not 35).
export const GRACE_MS = 30 * 60_000, GRACE_SHARE = 0.2;
export const graceOf = spec => { const p = periodOf(spec?.trigger); return p ? Math.min(GRACE_MS, Math.round(p * GRACE_SHARE)) : GRACE_MS; };
const TEST = { '=': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };

export function lineState(spec, samples, now, { since = null, checking = false, paused = false, grace = graceOf(spec), resumed = 0 } = {}) {
  if (!spec) return null;
  if (spec.reason) return { state: 'needs proof', count: 0, needed: null, reason: `the Proof row cannot be read: ${spec.reason}` };
  const s = spec.trigger?.schedule, period = spec.trigger?.type === 'Clock' && s ? s.every * MS[s.unit] : null;
  const runs = spec.kind === 'Hold' || spec.kind === 'Match';
  const needed = runs ? (period ? Math.max(1, Math.round(spec.window.ms / period)) : null) : 1;
  const all = (samples ?? []).filter(x => Number.isFinite(x?.made) && x.made <= now).sort((a, b) => a.made - b.made);
  const read = all.filter(x => x.unread !== true && typeof x.value === 'number' && Number.isFinite(x.value));
  const pass = x => TEST[spec.comparison](x.value, spec.number);
  let count = 0, start = null, missed = null, met = null, held = false, short = null;
  for (const x of read) {
    if (pass(x)) {
      if (!count) start = x.made;
      count += 1; missed = null; held = true;
      if (runs ? (period ? count >= needed : x.made - start >= spec.window.ms) : true) { met = x; break; }
    } else if (runs) { count = 0; start = null; if (held) missed = x; else short = x; }
  }
  const of = n => (needed ? `${n} of ${needed}` : `${n}`);
  if (met) return { state: 'met', count, needed, reason: `${spec.kind}: met by the reading made ${iso(met.made)}` };
  if (checking) return { state: 'checking', count, needed, reason: 'a review reads the proof now' };
  if (missed) return { state: 'failed', count, needed, reason: `the reading made ${iso(missed.made)} gave ${missed.value}, not ${spec.comparison} ${spec.number}` };
  if (!paused) {
    // A check-in skipped on purpose (its work stream is paused) was heard: a line whose stream is off is never late for it.
    const kept = [...read, ...all.filter(skipped)];
    const last = kept.length ? Math.max(...kept.map(heard)) : since;
    if (period && last != null && now > Math.max(last, resumed) + period + grace) {
      return { state: 'late', count, needed, gap: last, reason: `no reading since ${iso(last)}; one was due every ${s.every} ${s.unit}${s.every > 1 ? 's' : ''}` };
    }
    if (!period && all.length && all.at(-1).unread === true && all.at(-1) !== read.at(-1)) {
      return { state: 'late', count, needed, gap: all.at(-1).made, reason: `the source could not be read at ${iso(all.at(-1).made)}` };
    }
  }
  if (runs && !held && short) return { state: 'needs proof', count, needed, reason: `not held yet: the reading made ${iso(short.made)} gave ${short.value}, not ${spec.comparison} ${spec.number}` };
  return { state: 'needs proof', count, needed, reason: runs ? `${of(count)} readings in a row` : 'no reading has met the target yet' };
}
const iso = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
// A proof line whose latest read sample does not meet its rule, or that has none: its work is missing, so a review may file a ticket
// for it while the line is at wait (OSS-3123's review wrote 4 such tickets and none was filed, 2026-12-20).
export function shortOfTarget(spec, samples) {
  if (!spec || spec.reason || !TEST[spec.comparison]) return false;
  const last = (samples ?? []).filter(x => Number.isFinite(x?.made) && x.unread !== true && typeof x.value === 'number' && Number.isFinite(x.value)).sort((a, b) => a.made - b.made).at(-1);
  return !last || !TEST[spec.comparison](last.value, spec.number);
}
// When a read sample last came: the last look that returned it (`got`, src/db.mjs samples), never before its proof was made.
const heard = x => Math.max(x.made, Number.isFinite(x.got) ? x.got : -Infinity);
const skipped = x => typeof x?.skipped === 'string';

// The first time after `now` a Clock schedule (readProof's trigger.schedule) falls, in UTC: daily and weekly at their HH:MM, every N
// minutes, hours or days from now.
export function nextClock(s, now) {
  if (!s.at) return now + s.every * MS[s.unit];
  const [h, m] = s.at.split(':').map(Number), d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  if (s.day) t += ((DAYS.indexOf(s.day) - new Date(t).getUTCDay() + 7) % 7) * MS.day;
  while (t <= now) t += s.every * MS.day;
  return t;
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

// When a Clock line turns late with no new reading (ms), for the engine's timer; null for an Event line or one with no clock yet.
// Takes the same samples and options as lineState.
export function lateAt(spec, samples, { since = null, grace = graceOf(spec), resumed = 0 } = {}) {
  const s = spec?.trigger?.type === 'Clock' ? spec.trigger.schedule : null;
  const last = (samples ?? []).filter(x => x?.unread !== true && ((typeof x?.value === 'number' && Number.isFinite(x.value)) || skipped(x))).reduce((m, x) => Math.max(m, heard(x)), -Infinity);
  const from = Number.isFinite(last) ? last : since;
  return s && from != null ? Math.max(from, resumed) + s.every * MS[s.unit] + grace + 1 : null;
}

// Each line of an outcome with its proof in one shape (GET /api/tickets/:id): `samples` (its readings, oldest first, from samplesOf),
// `proofState` (lineState counted from its mark as the engine counts it: late and failed are two states), `nextCheck` (ms: a Clock
// line's next scheduled time, not that time plus its grace (owner, 2026-12-19), else the stored next look of a line at wait; null for a met line and an Event line,
// which is checked when its event comes) and `parents` (the numbers of the lines its After row names). A line with no proof gives
// samples [], proofState null and parents from its After row. `locked` and `waitsFor` (from lockOf, src/proof-look.mjs lockOn): the
// proof is locked while waitsFor build tickets under the line are open; a locked line is never due (nextCheck null) and needs proof.
export function lineProofs(lines, samplesOf, now, lockOf = () => ({ locked: false, waitsFor: 0 })) {
  const tree = lineTree(lines);
  return lines.map((l, i) => {
    const from = l.mark?.from ?? null, { locked, waitsFor } = lockOf(l);
    const samples = l.proof ? samplesOf(l).map(({ line, ...s }) => s) : [];
    const proofState = !l.proof ? null : locked && l.state !== 'met'
      ? { state: 'needs proof', count: 0, needed: lineState(l.proof, [], now)?.needed ?? null, reason: `waits for ${waitsFor} build ticket${waitsFor > 1 ? 's' : ''} under it to be done` }
      : lineState(l.proof, samples.filter(x => from == null || x.made > from), now, { since: from ?? l.mark?.since ?? now, paused: l.state === 'met' });
    const s = l.proof?.trigger?.type === 'Clock' ? l.proof.trigger.schedule : null;
    const nextCheck = l.state === 'met' || locked || l.proof?.trigger?.type === 'Event' ? null : s ? nextClock(s, now) : l.state === 'wait' ? l.next ?? null : null;
    return { ...l, samples, proofState, nextCheck, parents: tree[i].parents, locked, waitsFor };
  });
}
