// The proof writing standard (`outcome-factory proof audit --standard`): one read-only pass over the unmet lines of open outcomes. It
// names each proof that breaks a rule code can check, so a person can read it. It reads the proof's shape, never the words of a line,
// and changes nothing. Each rule has a name and a fix. A met line is never listed.
import { openOutcomes } from './proof-check.mjs';
import { byCode } from './proof-read.mjs';
import { selectFault, windowMs } from './proof-typed.mjs';

const HOUR = 3_600_000;
export const MAX_WINDOW_HOURS = 6;
const LOOKBACK = /--(?:hours?|since|last|ago|window)\b/;
const ADDS = [/\$\([^)]*\)\s*\+\s*\$\(/, /\$\(\(.*\+.*\)\)/, /\bpaste\s+-sd\s*\+/, /\bs\s*\+=/, /\bbc\b/, /\bexpr\b[^|;]*\s\+\s/];
const NON_NEGATIVE = ['count', 'bytes', 'percent', 'seconds', 'minutes', 'hours', 'days', 'dollars'];

// Whether a number target is true for every value its unit can take: at least 0, or at most 100 percent.
export function alwaysTrue(t) {
  if (!t || typeof t !== 'object' || !NON_NEGATIVE.includes(t.unit) || !Number.isFinite(t.number)) return false;
  const { comparison: c, number: n } = t;
  if (c === '>=') return n <= 0;
  if (c === '>') return n < 0;
  if (c === '!=') return n < 0 || (t.unit === 'percent' && n > 100);
  if (c === '<=') return t.unit === 'percent' && n >= 100;
  if (c === '<') return t.unit === 'percent' && n > 100;
  return false;
}

export const RULES = {
  'no-measure': 'give "measure": plain words, at most 120 characters, for what the target counts or what is true',
  'always-true-target': 'give a target a value can miss, not "at least 0"',
  'window-beside-lookback': 'drop the window: a command that looks back over hours already holds a span',
  'window-over-6-hours': `give a window of at most ${MAX_WINDOW_HOURS} hours, or none`,
  'event-on-code-source': 'use a clock trigger: code reads this source on a timer, and no event announces its change',
  'source-code-cannot-read': 'name a typed source with a selector code can run, and give judged text the target "yes"',
  'adds-counts': 'read one count in each proof, never a sum of different counts',
};

// The rules one proof breaks, by name.
export function breaks(p) {
  const out = [], s = p.source ?? {}, cmd = String(s.command ?? '');
  if (typeof p.measure !== 'string' || !p.measure.trim()) out.push('no-measure');
  if (alwaysTrue(p.target)) out.push('always-true-target');
  if (p.window && s.type === 'command' && LOOKBACK.test(cmd)) out.push('window-beside-lookback');
  if (p.window && windowMs(p.window) > MAX_WINDOW_HOURS * HOUR) out.push('window-over-6-hours');
  if (p.trigger?.type === 'event' && p.trigger.event !== 'proof-met' && byCode(p)) out.push('event-on-code-source');
  const numeric = p.target !== null && typeof p.target === 'object';
  const noSelector = byCode(p) && selectFault(s.type, s.select ?? (s.type === 'command' ? 'number' : null)) !== null;
  if (noSelector || (s.type === 'judged-text' && numeric)) out.push('source-code-cannot-read');
  if (s.type === 'command' && ADDS.some(re => re.test(cmd))) out.push('adds-counts');
  return out;
}

// rows: { outcome, line, rule, fix } for each unmet line of each open outcome, one for each rule it breaks. Read only.
export function standardRows(db, { parentJob = 'review' } = {}) {
  const rows = [];
  for (const o of openOutcomes(db, { parentJob })) {
    for (const l of db.lines(o.id)) {
      if (!l.proof || l.state === 'met') continue;
      for (const rule of breaks(l.proof)) rows.push({ outcome: o.id, line: l.line, rule, fix: RULES[rule] });
    }
  }
  return rows;
}

export const standardLines = rows => rows.map(r => `${r.outcome}\tline ${r.line}\t${r.rule}\tfix: ${r.fix}`);
