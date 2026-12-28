// What only the engine remembers, kept as one small record in the database (`meta`, key `engine_facts`), so another process can
// read it: the pause, the layout of the work streams, the slot counts, the settings file's answers, the last meter reading, the
// update state and the running previews. The engine writes the record when a fact changes; the API reads every one of these
// from it, in the engine and in a process that has only the database.
export const FACTS_KEY = 'engine_facts';

// A Set is written as a list: the record is JSON.
const plain = (_k, v) => (v instanceof Set ? [...v] : v);

export function readFacts(db) {
  try { const v = JSON.parse(db.meta(FACTS_KEY) ?? 'null'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

// Merges `part` into the record and writes it only when it changed. Returns true when it wrote.
export function writeFacts(db, part) {
  const next = JSON.stringify({ ...readFacts(db), ...JSON.parse(JSON.stringify(part, plain)) });
  if (db.meta(FACTS_KEY) === next) return false;
  db.meta(FACTS_KEY, next);
  return true;
}
