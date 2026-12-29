// A done ticket never opens again (owner). New work on it, or a problem that returned, is a new ticket linked to it, filed through the
// engine's one ticket door (src/child.mjs fileChild) beside it. `key` names the filing, so a restart files nothing twice.
import { fileChild } from './child.mjs';
import { childRefusal } from './board-facts.mjs';
import { doneWhenDetail } from './stage.mjs';

export async function fileFollowUp(db, adapters, id, { key, title = null, text = '' }) {
  const t = db.ticket(id), parentJob = adapters.tracker?.parentJob ?? 'review';
  let place = t.parent ?? null;
  for (let n = 0; place && childRefusal(db, place, { parentJob }) && n < 50; n++) place = db.ticket(place)?.parent ?? null;
  let line = place && place === t.parent ? [t.line].flat().find(Number.isInteger) : undefined;
  // A line the outcome's text no longer has is not named: the filing check would refuse the ticket for ever.
  const lines = line === undefined ? 0 : db.lines(place).length || doneWhenDetail(db.ticket(place).body).length;
  if (lines && line > lines) line = undefined;
  const made = await fileChild(db, adapters, place ?? id, { ...(place ? {} : { under: null }), key: `followup:${key}`, title: String(title ?? `Follow-up: ${t.title ?? id}`).slice(0, 200),
    body: [`Follows ${id}, which is done and stays done.`, text, t.body].filter(Boolean).join('\n\n'), job: t.job ?? adapters.tracker?.defaultJob ?? 'build',
    ...(t.repo ? { repo: t.repo } : {}), ...(line === undefined ? {} : { line }), ...(t.roles?.includes('owner-review') ? { roles: ['owner-review'] } : {}) });
  db.addEntry({ ticket: id, kind: 'note', key: `followup:${key}`, body: { text: `New work is in ${made}. This ticket stays done.` } });
  return made;
}

// The owner starts work he put off: a parked ticket has its park lifted, a stopped one opens, and a done one gets a follow-up.
// Returns the id of the ticket that runs the work, or null when nothing changed.
export async function startAgain(db, id, adapters, { key, text }) {
  const t = db.ticket(id), tracker = adapters.tracker?.name ?? null;
  if (!t) return null;
  if (t.stage === 'done') return fileFollowUp(db, adapters, id, { key: `${key}:${id}`, text });
  if (t.intent === 'held') {
    db.tx(() => { db.lift(id); db.setIntent(id, 'open', tracker); db.setIntent(id, 'open'); });
    return id;
  }
  return db.reopen(id, tracker) ? id : null;
}
