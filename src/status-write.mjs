// The one place a tracker status is written. Every write of every tracker adapter and of src/ goes through `writeStatus`: it stores a
// `status` entry (ticket, status, cause, time) and then calls the adapter's `moveTo`. A test (tests/only-people-cancel.test.mjs) fails
// on any other call of `moveTo`. Canceled is written only for a person (`person`, with the record of the act) or a listed close that
// posts its comment first: `duplicate` (names the ticket that holds the work), `superseded` (names what replaces it) or `nothing left`
// (says why). Any other Canceled is not sent and raises one alarm. A ticket the tracker already reads as Canceled or Duplicate gets no
// status write and no comment.

export const CLOSES = ['duplicate', 'superseded', 'nothing left'];
// Why a stopped stage was reached (the `cause` of a stage entry): a person, a listed close, a failed run, or a cancelled run no rule names.
export const STOP_CAUSES = ['person', ...CLOSES, 'failed'];
export const STOP_WHY = 'stop:why:'; // kv key + ticket id: { cause, text, by } kept while an intent of `cancelled` is owed or held
export const PARK_TEXT = 'A run of this ticket was cancelled, so the ticket is parked in Backlog. Move it to Todo to start it.';
export const PARKED = 'Backlog';

const key = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
// A status that closes a ticket for good: Canceled, Not planned, Duplicate, or the adapter's own stop status.
export const isCancelStatus = (status, stopped = null) => /^(canceled|cancelled|notplanned|duplicate|wontdo|wontfix)$/.test(key(status)) || (!!stopped && key(status) === key(stopped));

// Why a Canceled write is not allowed, or null when it is.
export function cancelFault({ cause, text, by }) {
  if (cause === 'person') return by ? null : 'a person\'s cancel has no record of the act';
  if (CLOSES.includes(cause)) return String(text ?? '').trim() ? null : `a close as ${cause} has no comment that says why`;
  return `the cause ${cause ?? 'none'} is no person's cancel and no listed close`;
}

// Stores one write before the tracker call. A `ref` makes a retry of the same write one entry.
export function recordStatus(db, { id, status, cause, by = null, commented = false, ref = null }) {
  if (!db) return;
  db.addEntry({ ticket: id, kind: 'status', key: `status:${id}:${key(status)}:${cause}:${ref ?? db.now()}`,
    body: { status, cause: String(cause ?? 'none'), ...(by ? { by } : {}), ...(commented ? { commented: true } : {}), sent: true } });
}

// Returns what `moveTo` returns (false when the tracker has no such status), `'kept'` when the tracker already reads the ticket as
// Canceled or Duplicate (`current`: the ticket as the tracker reads it now) and `'refused'` for a Canceled with no allowed cause.
// A close writes its comment first, with a key that makes a repeat the same comment.
export async function writeStatus({ db = null, tracker = null, moveTo = tracker?.moveTo?.bind(tracker), comment = tracker?.comment?.bind(tracker), id, status, cause, by = null,
  text = null, ref = null, current = null, stopped = null }) {
  const cancel = isCancelStatus(status, stopped);
  let commented = false;
  if (cancel) {
    if (current?.intent === 'cancelled') return 'kept';
    const fault = cancelFault({ cause, text, by });
    if (fault) {
      db?.alarm({ key: `canceled-refused:${id}:${cause ?? 'none'}`, ticket: db.ticket(id) ? id : null, text: `${id}: a write of ${status} was not sent: ${fault}.` });
      return 'refused';
    }
    if (CLOSES.includes(cause)) { await comment(id, String(text).trim(), `close:${id}:${cause}`); commented = true; }
  }
  recordStatus(db, { id, status, cause, by, commented, ref });
  return moveTo(id, status);
}

// The stop comment of a failed run: its kind (never `fatal` without a fatal finding), the step and the error. Recorded with its kind.
export function stopNote(db, id) {
  const finding = db.entries(id, 'finding').findLast(e => e.body?.dropped || e.body?.step || e.body?.kind || e.body?.state === 'failed')?.body ?? null;
  const run = db.runsOf(id).findLast(r => r.state === 'failed') ?? db.runsOf(id).at(-1);
  const bad = run && db.runSteps(run.id).findLast(s => s.state === 'failed');
  const kind = finding?.kind ?? 'failed', step = finding?.step ?? bad?.id ?? null;
  const error = String(finding?.error ?? bad?.output?.error ?? bad?.output?.failure?.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const what = `${step ? `the step ${step} failed` : 'its run failed'}${error ? `: ${error}` : ''}`;
  return { kind, finding: !!finding, step,
    text: `The engine stopped work on this ticket (${kind}${finding?.class ? `, ${finding.class}` : ''}): ${what.replace(/\.$/, '')}. The ticket keeps its status. Run "outcome-factory restart ${id}" to start it again.` };
}

// A run cancel that no engine cause names (a person's, or one with no cause) parks its ticket: intent held, here at once. The tracker half
// is `parkInTracker`. Written once for a run.
export function parkHere(db, run) {
  const t = db.ticket(run.ticket);
  if (!t) return;
  db.tx(() => {
    if (t.intent !== 'held') db.upsertTicket({ id: t.id, source: t.source, intent: 'held' });
    db.addEntry({ ticket: t.id, kind: 'park', key: `park:${run.id}`, body: { run: run.id, text: PARK_TEXT } });
  });
}
// The tracker half: one comment, then Backlog (as the stop sign route writes it). A repeat posts nothing new.
export async function parkInTracker({ db, tracker, run }) {
  const t = db.ticket(run.ticket);
  if (!t || !tracker?.comment) return;
  await tracker.comment(t.id, PARK_TEXT, `park:${run.id}`);
  if (tracker.name !== 'local' && t.source === tracker.name) await writeStatus({ db, tracker, id: t.id, status: PARKED, cause: 'parked', ref: `park:${run.id}`, current: null });
}
