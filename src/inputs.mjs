// What a run was started on (OSS-4689): the hash of the inputs a person or an outside event can change. The restart rule
// (src/restart-gate.mjs) starts the same job on a ticket again only when this hash differs, or what stopped the run cleared.
// A leaf: it reads the database through its public reads and imports nothing of the engine.
//
// In the hash: the job, the ticket's title, text, labels, repository, parent and reopen time; each blocker and each child
// with its stage; the Done-when lines with their text and state; the pull request events of the ticket; the owner's answers,
// instructions and notes; the job's runbook (by its hash).
// Not in it: any line the engine or an agent wrote (notes, findings, send-backs, the engine's decided answers), the main head,
// the engine version, ranks, priorities, lanes and times.
import { createHash } from 'node:crypto';

const sha = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ENGINE_NOTE = /engine|budget hold/i;

// The entries that are a person's: an answer he gave (not one the engine decided for him), a note, an instruction he typed.
export const fromOwner = e => (e.kind === 'answer' && !ENGINE_NOTE.test(String(e.body?.note ?? '')))
  || e.kind === 'note' && /^n:/.test(e.key ?? '')
  || (e.kind === 'instruction' && /^n:/.test(e.key ?? ''));

// Whether a person (never the engine) said or did something after `since`: an answer he gave, a note or instruction he typed, or the
// ticket opened again. The restart rule (rule f) and the stops count both read it, so the two never disagree on what a person's input is.
export const ENGINE_OPENED = 'engine-opened:'; // db.kv key: the `opened` time the engine itself wrote, which is no reopen by a person
export const ownerInputAfter = (db, id, since) => db.entries(id).some(e => fromOwner(e) && e.at >= since) || openedByPerson(db, id) >= since;
const openedByPerson = (db, id) => { const o = db.ticket(id)?.opened ?? 0; return String(o) === db.kv(`${ENGINE_OPENED}${id}`) ? 0 : o; }; // a tie in one millisecond counts: a person typed it as the run ended

// The two parts of the record, each a hash: `core` (the ticket, its links, lines and events, the runbook) and `owner` (what he
// said and when he reopened it). `until` leaves out the owner's entries newer than it: what he said after a run's last step
// began is no part of that run's record, so it counts as a change.
export function inputParts(db, id, { runbook = null, until = Infinity } = {}) {
  const t = db.ticket(id);
  if (!t) throw new Error(`no ticket ${id}`);
  const stage = x => db.ticket(x)?.stage ?? null;
  const lines = db.lines(id).map(l => [l.line, l.text, l.state ?? null]);
  const prs = db.eventsOf([id]).filter(e => /^pr\./.test(e.type)).map(e => [e.type, e.key ?? e.at]);
  const core = sha([t.job, t.title ?? null, t.body ?? null, [...(t.labels ?? [])].sort(), t.repo ?? null, t.parent ?? null,
    (t.blockers ?? []).map(b => [b, stage(b)]), [...(t.closedBlockers ?? [])].sort(),
    db.children(id).map(k => [k.id, k.stage]).sort(), lines, prs, runbook]);
  const said = db.entries(id).filter(e => fromOwner(e) && e.at <= until).map(e => [e.kind, e.key, e.body?.text ?? null, e.body?.choice ?? null]);
  const owner = sha([said, t.opened ?? null]);
  return { core, owner };
}

// The stored form: both parts, `core.owner`, so a later read can tell which part changed.
export const inputsOf = (db, id, o) => { const p = inputParts(db, id, o); return `${p.core}.${p.owner}`; };
export const partsOf = s => { const [core, owner] = String(s ?? '').split('.'); return { core, owner }; };
