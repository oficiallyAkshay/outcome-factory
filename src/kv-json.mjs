// The one reader of a stored JSON value: a missing, empty or corrupt value, or a store that cannot read, gives the fallback, never a throw.
export function kvJson(db, key, fallback = null) {
  try { return JSON.parse(db.kv(key)) ?? fallback; } catch { return fallback; }
}
