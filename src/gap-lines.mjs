// The lines with a proof that need a look of the review and get none from the proof check. The router starts the review for them, the
// restart rule (src/restart-gate.mjs) lets a look start when only time has passed, and the review step (src/steps.mjs) reads them.
import { CLOSED_STAGE } from './stage.mjs';
import { isGate } from './board-facts.mjs';
import { missingOf, leftOpen } from './missing.mjs';
import { noNumber } from './proof-unread.mjs';
import { watchHold } from './watch.mjs';

export const openKid = (k, asked) => !isGate(k) && (!CLOSED_STAGE.includes(k.stage) || (k.stage === 'done' && asked(k.id)));

// Two rules share a proof line. While it is open, the proof line files its own fix when it keeps missing (src/proof-why.mjs, src/proof-unread.mjs).
// Once every work ticket under it is closed, the outcome review looks GAP_WAIT later, whatever the proof's interval, for a structural
// block: something that keeps the line from ever being met. One look takes in every such line of the outcome that is not met yet, with its why:
//   missing    a finished ticket reported a part it left out, or a finding (src/build-findings.mjs missingOf)
//   red        the line reads not met
//   no number  the newest reading of its proof gave no value
//   short      its proof gives a value that is not the target yet
// A line whose last ticket closed less than GAP_WAIT ago is left for its own look. The review never judges these lines: it only files.
// `due` marks the lines whose look this is. The review leaves a `gaps:<run>` note with their finishes (src/steps.mjs lookedAtGaps), and only a
// later finish starts a look again. A look may give a time to look again (`again`): with still no number then, the same finishes get
// one more look, GAP_LOOKS in all. A number that came and misses is the proof line's to fix.
// now: the time the lines are read for. A run reads them as of its own start, so a number that arrives as it starts changes nothing.
// Returns [{ line, name, why, reason, finished: ['<ticket>@<time>'], left: [the tickets that left a part open], due }], empty while none is due.
export const GAPS = 'gaps:', NO_NUMBER = 'no number', FINISHED = 'finished', GAP_WAIT = 10 * 60_000, GAP_LOOKS = 3;
const askedBy = db => id => db.openQuestion(id) !== null;

// Each unmet proof line whose tickets are all closed: `first` is GAP_WAIT after the last close, `at` when its next look comes (it may be past), null for none.
function finishedProofs(db, t, kids, asked, now) {
  const lines = db.lines(t.id).filter(l => l.proof && !l.settled && l.state !== 'met' && l.mark?.state !== 'met');
  if (!lines.length) return [];
  const work = kids.filter(k => !isGate(k)), looks = db.entries(t.id, 'note').filter(e => e.key.startsWith(GAPS)).flatMap(e => e.body.looked ?? []);
  const doneAt = k => db.entries(k.id, 'stage').filter(e => CLOSED_STAGE.includes(e.body.stage)).at(-1)?.at ?? 0;
  return lines.flatMap(l => {
    const mine = work.filter(k => [k.line].flat().includes(l.line));
    if (!mine.length || mine.some(k => openKid(k, asked))) return [];
    const name = l.key ?? l.line, finished = mine.map(k => `${k.id}@${doneAt(k)}`), first = Math.max(...mine.map(doneAt)) + GAP_WAIT;
    // Only a look that asked for a block counts (`block`): the looks stored before this rule asked only for a part left out.
    const same = looks.filter(x => x.block && x.name === name && finished.every(f => x.finished?.includes(f)));
    const again = same.length < GAP_LOOKS && Number.isFinite(same.at(-1)?.again) && noValue(db, t, l, now) !== null;
    return [{ l, name, mine, finished, first, at: !same.length ? first : again ? Math.max(first, same.at(-1).again) : null }];
  });
}
const noValue = (db, t, l, now) => noNumber(l, db.checkIns(t.id, l.line).filter(c => !(c.got > now)));

export function gapLines(db, t, kids = db.children(t.id), asked = askedBy(db), now = db.now()) {
  const over = finishedProofs(db, t, kids, asked, now), isDue = x => x.at !== null && now >= x.at;
  if (!over.some(isDue)) return [];
  return over.filter(x => now >= x.first).map(x => {
    const { l, name, mine, finished } = x, left = mine.filter(k => leftOpen(missingOf(db, k.id))).map(k => k.id), red = l.state === 'not met', words = noValue(db, t, l, now);
    const why = red ? 'red' : left.length ? 'missing' : words !== null ? NO_NUMBER : 'short';
    const reason = [red && (l.mark?.reason ?? 'its proof is not met'), left.length && `${left.join(', ')} left a part open`, !red && words !== null && `no number yet: ${words}`, why === 'short' && 'its number is not at the target yet'].filter(Boolean).join('; ');
    return { line: l.line, name, why, reason, finished, left, due: isDue(x) };
  });
}

// When the review of an outcome looks next because of the clock, as { at, why: 'watch' | 'finished' }, or null: the watch of its lines at
// wait (src/watch.mjs watchHold), or the look at its finished proof lines. A time already past is due and waits for its turn.
export function nextReview(db, t, kids = db.children(t.id), now = db.now()) {
  if (t.job !== 'review' || CLOSED_STAGE.includes(t.stage)) return null;
  const asked = askedBy(db), looks = finishedProofs(db, t, kids, asked, now).filter(x => x.at !== null).map(x => x.at);
  const until = kids.some(k => openKid(k, asked)) ? null : watchHold(db, t.id, db.lines(t.id), now)?.until;
  const times = [...(Number.isFinite(until) ? [{ at: until, why: 'watch' }] : []), ...(looks.length ? [{ at: Math.min(...looks), why: FINISHED }] : [])];
  return times.sort((a, b) => a.at - b.at)[0] ?? null;
}
