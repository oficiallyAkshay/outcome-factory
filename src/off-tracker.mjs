// With a tracker other than the local board connected, every ticket on the board is one of that tracker's (src/db.mjs upsertTicket
// refuses any other new one). A ticket stored before that rule, or while no tracker was connected, is filed in the tracker here: once,
// under the same parent and Done-when line, its text naming its branch, pull request and open question. The board copy then closes
// with a note that names the new ticket. Closed ones stay as history. Until this has run, the copy starts nothing (src/router.mjs).
// It runs at start (bin/of.mjs) and after each tracker read (src/intake.mjs pullAndTick). A ticket the tracker refuses raises one
// alarm that names it and the reason, and is tried again after RETRY_MS. A refusal no try clears (a stop fault) is made once instead:
// it is skipped until the settings, the engine start or Try again changes it (src/refused-call.mjs).
import { CLOSED_TICKET } from './stage.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { recordStatus } from './status-write.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

const RETRY_MS = 15 * 60_000;
const CLOSED = CLOSED_TICKET;

// The text of the tracker's copy: the ticket's own text, then what the board knew of its work.
function movedText(db, t, prefix) {
  const runs = db.runsOf(t.id), pr = runs.map(r => db.pr(r.id)).filter(Boolean).at(-1), q = db.openQuestion(t.id);
  const facts = [`Moved from the engine's own board, where it was ${t.id}.`,
    ...(runs.length ? [`Branch: ${branchFor(t.id, prefix)}.`] : []),
    ...(pr ? [`Pull request: ${pr}.`] : []),
    ...(q ? [`Open question: ${String(q.body?.text ?? q.body?.title ?? '').trim() || 'one is open'}`] : [])];
  return [t.body?.trim(), '---', facts.join('\n')].filter(Boolean).join('\n\n');
}

// Returns [{ from, to }] for each ticket filed now and [{ from, error }] for each the tracker refused.
export async function fileOffTracker(db, tracker, { prefix } = {}) {
  const name = tracker?.name;
  if (!name || name === 'local' || typeof tracker.create !== 'function' || db.tracker?.() !== name) return [];
  const left = new Map(db.tickets().filter(t => db.offTracker(t) && !CLOSED.includes(t.intent)).map(t => [t.id, t]));
  const out = [], done = new Map();
  const file = async t => {
    if (done.has(t.id)) return done.get(t.id);
    done.set(t.id, null);
    const key = `off-tracker:${t.id}`;
    if ((db.alarmed(key).until ?? 0) > db.now()) return null;
    // Its parent first, when that is a board copy too: the child goes under the parent's new ticket.
    const up = t.parent && left.has(t.parent) ? await file(left.get(t.parent)) : t.parent;
    if (t.parent && left.has(t.parent) && !up) return null;
    const parent = up && !db.offTracker(db.ticket(up) ?? { source: name }) ? up : null;
    try {
      const got = await guarded(db, { name: 'off-tracker', target: t.id, settings: name, named: true }, () => tracker.create({ title: t.title ?? t.id, body: movedText(db, t, prefix), parent, job: t.job ?? null,
        kind: t.kind ?? 'work', repo: t.repo ?? null, roles: t.roles ?? [], key }));
      if (got === SKIPPED) { out.push({ from: t.id, error: 'refused' }); return null; }
      const { refused: _r, unmapped: _u, stage: _s, ...made } = got;
      db.tx(() => {
        if (!db.ticket(made.id)) db.upsertTicket({ title: t.title, body: t.body, job: t.job ?? null, blockers: [], ...made, parent, line: t.line ?? null, source: name }, { by: 'engine' });
        // A listed close, `duplicate`: the comment (it names the ticket that holds the work) is written first, then the close and its record.
        const said = `Filed in ${name} as ${made.id}. This copy on the engine's board is closed.`;
        db.addEntry({ ticket: t.id, kind: 'finding', key: `moved:${t.id}`, body: { text: said, by: 'engine' } });
        db.setIntent(t.id, 'cancelled', null, { cause: 'duplicate', text: said });
        recordStatus(db, { id: t.id, status: 'Canceled', cause: 'duplicate', commented: true, ref: 'moved' });
      });
      db.clearAlarm(key);
      done.set(t.id, made.id);
      out.push({ from: t.id, to: made.id });
      return made.id;
    } catch (e) {
      const error = String(e?.message ?? e).slice(0, 300);
      db.alarm({ key, ticket: t.id, text: `${t.id} is not in ${name}, and filing it there failed: ${error}`, until: db.now() + RETRY_MS });
      out.push({ from: t.id, error });
      return null;
    }
  };
  for (const t of left.values()) await file(t);
  return out;
}
