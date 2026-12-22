// A step that GitHub refused because its repository is archived (read only) is held with that plain reason (src/diagnose.mjs gives the
// cause). No try can clear the refusal, so it is never run again as a passing fault, never files an engine fix and asks no one. The
// engine reads the repository's state every ARCHIVED_LOOK_MS and runs the step again by itself once GitHub says it is open again.
import { event } from './until.mjs';

export const ARCHIVED_REASON = 'its repository is archived';
export const ARCHIVED_LOOK_MS = 3600_000;

// What ends the hold: the next look only (one GitHub read an hour), never the controller's recheck.
export const archivedUntil = db => event('repo.unarchived', { recheck: false, at: db.now() + ARCHIVED_LOOK_MS });

// Hold the step that broke on the refusal. Returns the runner's result.
export function holdArchived(db, { ticket, run, sid, error }) {
  const n = (db.step(run, sid)?.output?.archived?.n ?? 0) + 1;
  db.tx(() => {
    db.setStep(run, sid, 'waiting', { archived: { n, error: String(error ?? '').slice(0, 500) }, until: archivedUntil(db) });
    if (n === 1) db.addEntry({ ticket, kind: 'note', key: `archived:${run}:${sid}`, body: { text: `Held: ${ARCHIVED_REASON} on GitHub, so it is read only. The engine looks every hour and starts it again by itself once the repository is open again.` } });
  });
  return { state: 'waiting', step: sid, archived: true };
}

// Is the repository still archived? A read that fails (a network fault, a limit) counts as still archived, so the hold looks again
// later. A host that cannot say (no read) runs the step again: a second refusal holds it again.
export async function stillArchived(hub) {
  if (typeof hub?.archived !== 'function') return false;
  return hub.archived().then(a => a !== false, () => true);
}
