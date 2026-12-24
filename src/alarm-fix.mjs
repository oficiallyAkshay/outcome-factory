// A repeating alarm of the fix class gets one fix ticket, through the one fix index (src/fixes.mjs, kind alarm), and is marked acted.
// Repeating: the alarm stands and has been raised at least REPEATS times in its episode. An alarm that only the owner can clear or that
// ends by itself is never filed: it has its own todo or its own end. `unacted` is what `outcome-factory alarms check unacted` prints.
import { writeFix } from './fixes.mjs';
import { ended } from './board-facts.mjs';

export const REPEATS = 3;

// The standing fix-class alarms that repeat and that nothing acted on yet.
export const unactedAlarms = db => db.alarms().filter(a => a.class === 'fix' && a.count >= REPEATS && !a.acted);
export const unactedCount = db => unactedAlarms(db).length;

// File one fix ticket for each of them under the config's `filing.alarms` outcome (a cause already filed and still open is reused),
// and mark each acted. Returns { filed, reused, failed }. An engine with no `filing.alarms` outcome files nothing.
export async function fixRepeating(db, adapters = {}, rules = {}) {
  const out = { filed: 0, reused: 0, failed: [] };
  const home = rules.filing?.alarms?.under ?? null, at = home ? db.ticket(home) : null;
  if (!adapters.tracker?.create || !at || ended(at)) return out;
  for (const a of unactedAlarms(db)) {
    try {
      const r = await writeFix(db, adapters, 'alarm', { alarm: a, under: home });
      db.alarmActed(a.key, `${r.reused ? 'reused' : 'filed'} the fix ${r.id}`);
      out[r.reused ? 'reused' : 'filed']++;
    } catch (e) { out.failed.push({ key: a.key, error: String(e?.message ?? e).split('\n')[0] }); }
  }
  return out;
}
