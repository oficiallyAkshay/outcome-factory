// The lines with a proof that need a look of the review and get none from the proof check. The router starts the review for them, the
// restart rule (src/restart-gate.mjs) lets a look start when only time has passed, and the review step (src/steps.mjs) reads them.
import { CLOSED_STAGE } from './stage.mjs';
import { isGate } from './board-facts.mjs';
import { missingOf, leftOpen } from './missing.mjs';
import { noNumber } from './proof-unread.mjs';
import { watchHold } from './watch.mjs';

export const openKid = (k, asked) => !isGate(k) && (!CLOSED_STAGE.includes(k.stage) || (k.stage === 'done' && asked(k.id)));

// The lines with a proof that need a ticket and have none: every work child that serves the line is done or stopped with no open
// question, and one of these holds:
//   missing    a finished child reported a missing part or a finding (src/build-findings.mjs missingOf)
//   red        the line reads not met
//   no number  the newest reading of its proof gave no value, GAP_WAIT after the last of those children closed, whatever the proof's interval
// The review never judges such a line: it only files for it. Each finish is looked at once: the review that ran leaves a `gaps:<run>`
// note with the finishes it saw (src/steps.mjs outcome.apply), and only a later finish, or a proof that turned red since, counts again.
// A look may leave a time to look again (`again`): with still no number then, the same finishes get one more look, GAP_LOOKS in all.
// now: the time the gaps are read for. A run reads them as of its own start, so a number that arrives as it starts changes nothing.
// Returns [{ line, why: 'missing' | 'red' | 'no number', reason, finished: ['<ticket>@<time>'], left: [the tickets that left a part open since the last look] }].
export const GAPS = 'gaps:', NO_NUMBER = 'no number', GAP_WAIT = 10 * 60_000, GAP_LOOKS = 3;
const askedBy = db => id => db.openQuestion(id) !== null;

// Each proof line whose work is finished: what its next look would read. `at` is when a look for a number comes (it may be past), null for none:
// only looks for a number count here, since a look at an open part or a red proof never asks whether the number can arrive.
function finishedProofs(db, t, kids, asked) {
  const lines = db.lines(t.id).filter(l => l.proof && !l.settled && l.state !== 'met' && l.mark?.state !== 'met');
  if (!lines.length) return [];
  const work = kids.filter(k => !isGate(k)), looks = db.entries(t.id, 'note').filter(e => e.key.startsWith(GAPS)).flatMap(e => e.body.looked ?? []);
  const doneAt = k => db.entries(k.id, 'stage').filter(e => CLOSED_STAGE.includes(e.body.stage)).at(-1)?.at ?? 0;
  return lines.flatMap(l => {
    const mine = work.filter(k => [k.line].flat().includes(l.line));
    if (!mine.length || mine.some(k => openKid(k, asked))) return [];
    const name = l.key ?? l.line, past = looks.filter(x => x.name === name), seen = new Set(past.flatMap(x => x.finished ?? []));
    const at = k => `${k.id}@${doneAt(k)}`, finished = mine.map(at), fresh = mine.filter(k => !seen.has(at(k)));
    const said = fresh.filter(k => leftOpen(missingOf(db, k.id))), red = l.state === 'not met' && (fresh.length > 0 || past.at(-1)?.why !== 'red');
    const same = past.filter(x => x.why === NO_NUMBER && finished.every(f => x.finished?.includes(f))), first = Math.max(...mine.map(doneAt)) + GAP_WAIT;
    const next = !same.length ? first : same.length < GAP_LOOKS && Number.isFinite(same.at(-1).again) ? Math.max(first, same.at(-1).again) : null;
    return [{ l, name, finished, said, red, at: next }];
  });
}
// The check-ins of a line are read last: only for a line whose time matters and whose finishes no look has settled.
const wordsOf = (db, t, l, now) => noNumber(l, db.checkIns(t.id, l.line).filter(c => !(c.got > now)));

export function gapLines(db, t, kids = db.children(t.id), asked = askedBy(db), now = db.now()) {
  return finishedProofs(db, t, kids, asked).flatMap(({ l, name, finished, said, red, at }) => {
    if (said.length || red) return [{ line: l.line, name, why: red ? 'red' : 'missing', reason: [red && (l.mark?.reason ?? 'its proof is not met'), said.length && `${said.map(k => k.id).join(', ')} left a part open`].filter(Boolean).join('; '), finished, left: said.map(k => k.id) }];
    if (at === null || now < at) return [];
    const words = wordsOf(db, t, l, now);
    return words === null ? [] : [{ line: l.line, name, why: NO_NUMBER, reason: `no number yet: ${words}`, finished, left: [] }];
  });
}

// When the review of an outcome looks next because of the clock, as { at, why: 'watch' | 'no number' }, or null: the watch of its lines at
// wait (src/watch.mjs watchHold), or the first look at a proof with no number. A time already past is due and waits for its turn.
export function nextReview(db, t, kids = db.children(t.id), now = db.now()) {
  if (t.job !== 'review' || CLOSED_STAGE.includes(t.stage)) return null;
  const asked = askedBy(db), numbers = finishedProofs(db, t, kids, asked).filter(x => x.at !== null && !x.said.length && !x.red && wordsOf(db, t, x.l, now) !== null).map(x => x.at);
  const until = kids.some(k => openKid(k, asked)) ? null : watchHold(db, t.id, db.lines(t.id), now)?.until;
  const times = [...(Number.isFinite(until) ? [{ at: until, why: 'watch' }] : []), ...(numbers.length ? [{ at: Math.min(...numbers), why: NO_NUMBER }] : [])];
  return times.sort((a, b) => a.at - b.at)[0] ?? null;
}
