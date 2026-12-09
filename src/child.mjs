// One way to file a child ticket, for a review that wants more work and for a workflow that files tickets:
// the outbound screen, the tracker's create (or the local fallback), one upsert into the db, and a 'made' record.
import { childTicket } from '../adapters/tracker/local.mjs';
import { privateWords, screenText, cleared } from './screen.mjs';

// Screen the texts of a set of child tickets ({ title, body }) in one pass; a stop raises its question on the parent.
export function screenChildren(db, adapters, parent, specs) {
  cleared(db, parent, screenText(Object.fromEntries(specs.flatMap((t, i) => [[`ticket ${i + 1} title`, t.title], [`ticket ${i + 1} body`, t.body]])), privateWords(adapters.screen?.wordsFile)));
}

// File one child under `parent`. A `key` already recorded on the parent returns its id and files nothing.
// spec: { title, body, blockers, job, kind, line, key }.
// The caller screens the text first (screenChildren). Returns the ticket id.
export async function fileChild(db, adapters, parent, spec) {
  const { key, ...t } = spec;
  const had = key && db.entries(parent, 'made').find(e => e.key === key);
  if (had) return had.body.id;
  const made = adapters.tracker?.create
    ? await adapters.tracker.create({ ...t, parent, key })
    : childTicket(db, { ...t, parent });
  // line: the parent's Done-when line the child serves. The tracker does not keep it, so it is stored here, also on a
  // ticket the tracker's create (or a pull that came first) already wrote.
  const line = Number.isInteger(t.line) && t.line >= 1 ? t.line : null;
  const stored = db.ticket(made.id);
  if (!stored) db.upsertTicket({ stage: 'new', title: t.title, body: t.body ?? null, parent, blockers: t.blockers ?? [], job: t.job ?? null, ...made, line, source: adapters.tracker?.name ?? db.ticket(parent)?.source ?? made.source ?? 'local' });
  else if (line !== null && stored.line == null) db.upsertTicket({ ...stored, line });
  if (key && !db.entries(parent, 'made').some(e => e.key === key)) db.addEntry({ ticket: parent, kind: 'made', key, body: { id: made.id } });
  return made.id;
}
