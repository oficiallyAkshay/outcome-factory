// Counts of the agent's reads of proofs (`outcome-factory proof agent-reads`): read only, from the stored lines and check-ins.
// The goal is zero agent reads of lines that code can read. A read is a stored check-in (not manual, not skipped) that began inside
// the window, on a line whose proof code does not read (src/proof-read.mjs byCode). Each rule reads the proof's shape, never a line's words.
import { byCode } from './proof-read.mjs';
import { SOURCES } from './proof-typed.mjs';
import { triggerOf } from './proof-schedule.mjs';
import { faultOf } from './stage.mjs';
import { lockOn } from './proof-look.mjs';

import { MINUTE, HOUR, DAY } from './time.mjs';
const UNIT = { minute: MINUTE, hour: HOUR, day: DAY };
const isOpen = t => t?.intent === 'open' && t.stage !== 'done';
const when = c => (Number.isFinite(c.began) ? c.began : c.made);
const TYPED = new Set(Object.keys(SOURCES).filter(t => t !== 'judged-text'));
const typedSource = p => p.source?.type !== 'judged-text';
const unreadOf = c => c.unread === true || typeof c.unread === 'string';
// The wait of a line's clock between two reads, or null for an event trigger.
function period(l) {
  const c = triggerOf(l)?.clock;
  return c ? c.every * UNIT[c.unit] : null;
}

// Every proof line of every outcome, with its check-ins (oldest first) and whether its outcome is open.
function proofLines(db) {
  const lines = db.allLines(), checkIns = db.allCheckIns(), out = [];
  for (const t of db.tickets()) for (const l of lines.get(t.id) ?? []) if (l.proof) out.push({ outcome: t.id, open: isOpen(t), l, ins: checkIns(t.id, l) });
  return out;
}
const reads = (x, from, to) => x.ins.filter(c => typeof c.skipped !== 'string' && when(c) >= from && when(c) <= to);

// --typed: agent reads of typed-source proofs in the window. Code reads every typed source (src/proof-read.mjs byCode); an agent
// read of one is a check-in that carries the agent's words (`saw`) on a proof code can read, or a read of a judged-text proof whose
// check-in names a typed source (the proof was moved from a typed source to judged-text). Plus 1 when code read no proof at all, so a zero is never a board that reads nothing.
export function typedCount(db, hours) {
  const now = db.now(), from = now - hours * HOUR;
  let n = 0, coded = false;
  for (const x of proofLines(db)) {
    if (byCode(x.l.proof)) {
      const r = reads(x, from, now);
      if (r.length) coded = true;
      n += r.filter(c => typeof c.saw === 'string' && c.saw !== '').length;
      continue;
    }
    n += reads(x, from, now).filter(c => TYPED.has(String(c.source ?? '').split(' ')[0])).length;
  }
  return n + (coded ? 0 : 1);
}

// --unchanged: reads of a judged-text proof in the window that gave the same value, source and words seen as the read before it
// on the same line: the evidence the reader started with had not changed.
export function unchangedCount(db, hours) {
  const now = db.now(), from = now - hours * HOUR;
  let n = 0;
  for (const x of proofLines(db)) {
    if (byCode(x.l.proof) || typedSource(x.l.proof)) continue;
    const seen = x.ins.filter(c => typeof c.skipped !== 'string' && !unreadOf(c));
    seen.forEach((c, i) => {
      const p = seen[i - 1];
      if (i && when(c) >= from && when(c) <= now && p.value === c.value && p.source === c.source && (p.saw ?? null) === (c.saw ?? null)) n += 1;
    });
  }
  return n;
}

// --unread-repeats: unread reads that came sooner than the doubled wait of their cause (the first repeat waits twice the line's
// clock; each next one twice the gap before it), plus lines whose unread cause repeats in the window with no open fix ticket or with
// more than one under the line.
export function unreadRepeatsCount(db, hours) {
  const now = db.now(), from = now - hours * HOUR;
  let n = 0;
  for (const x of proofLines(db)) {
    if (byCode(x.l.proof)) continue;
    const run = [];
    let repeated = false;
    for (const c of x.ins.filter(c => typeof c.skipped !== 'string')) {
      if (!unreadOf(c)) { run.length = 0; continue; }
      const cause = faultOf(c.reason ?? c.unread), last = run.at(-1);
      if (last && last.cause !== cause) run.length = 0;
      const prev = run.at(-1), before = run.at(-2), wait = prev && (before ? 2 * (prev.at - before.at) : period(x.l) != null ? 2 * period(x.l) : null);
      if (prev && when(c) >= from && when(c) <= now) {
        repeated = true;
        if (wait != null && when(c) - prev.at < wait) n += 1;
      }
      run.push({ cause, at: when(c) });
    }
    if (repeated && x.open) {
      const open = lockOn(db, x.outcome, x.l).waitsFor;
      if (open !== 1) n += 1;
    }
  }
  return n;
}
