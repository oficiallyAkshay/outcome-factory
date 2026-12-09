// One way to file a child ticket, for a review that wants more work and for a workflow that files tickets:
// the outbound screen, the tracker's create, one upsert into the db, and a 'made' record.
import { privateWords, screenText } from './screen.mjs';
import { cleared } from './questions.mjs';

// Screen the texts of a set of child tickets ({ title, body }) in one pass; a stop raises its question on the parent.
export function screenChildren(db, screen, parent, specs) {
  cleared(db, parent, screenText(Object.fromEntries(specs.flatMap((t, i) => [[`ticket ${i + 1} title`, t.title], [`ticket ${i + 1} body`, t.body]])), privateWords(screen?.wordsFile)));
}

// File one child under `parent`. A `key` already recorded on the parent returns its id and files nothing.
// The caller screens the text first (screenChildren). Returns the ticket id.
export async function fileChild(db, adapters, parent, spec) {
  const { key, ...t } = spec;
  const had = key && db.entries(parent, 'made').find(e => e.key === key);
  if (had) return had.body.id;
  const made = await adapters.tracker.create({ ...t, parent, key });
  // The ticket row and the 'made' record go in together, so a retry finds the record or finds neither.
  db.tx(() => {
    if (!db.ticket(made.id)) db.upsertTicket({ stage: 'new', title: t.title, body: t.body ?? null, parent, blockers: t.blockers ?? [], job: t.job ?? null, ...made, source: adapters.tracker.name ?? db.ticket(parent)?.source ?? made.source ?? 'local' });
    if (key && !db.entries(parent, 'made').some(e => e.key === key)) db.addEntry({ ticket: parent, kind: 'made', key, body: { id: made.id } });
  });
  return made.id;
}
