// One way to file a child ticket, for a review that wants more work and for a workflow that files tickets.
import { privateWords, screenText } from './screen.mjs';
import { cleared } from './questions.mjs';

// A stop raises its question on the parent.
export function screenChildren(db, screen, parent, specs) {
  cleared(db, parent, screenText(Object.fromEntries(specs.flatMap((t, i) => [[`ticket ${i + 1} title`, t.title], [`ticket ${i + 1} body`, t.body]])), privateWords(screen?.wordsFile)));
}

// A `key` already recorded on the parent returns its id and files nothing. The caller screens the text first.
export async function fileChild(db, adapters, parent, spec) {
  const { key, ...t } = spec;
  const had = key && db.entries(parent, 'made').find(e => e.key === key);
  if (had) return had.body.id;
  const made = await adapters.tracker.create({ ...t, parent, key });
  // line: the parent's Done-when line the child serves. The tracker does not keep it, so it is stored here, also on a
  // ticket the tracker's create (or a pull that came first) already wrote.
  const line = Number.isInteger(t.line) && t.line >= 1 ? t.line : null;
  // The ticket row and the 'made' record go in together, so a retry finds the record or finds neither.
  db.tx(() => {
    const stored = db.ticket(made.id);
    if (!stored) db.upsertTicket({ title: t.title, body: t.body ?? null, parent, blockers: t.blockers ?? [], job: t.job ?? null, ...made, line, source: adapters.tracker.name ?? db.ticket(parent)?.source ?? made.source ?? 'local' });
    else if (line !== null && stored.line == null) db.upsertTicket({ id: stored.id, source: stored.source, line });
    if (key && !db.entries(parent, 'made').some(e => e.key === key)) db.addEntry({ ticket: parent, kind: 'made', key, body: { id: made.id } });
  });
  return made.id;
}
