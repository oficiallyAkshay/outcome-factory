// The one reader of a stored JSON value: a missing, empty or corrupt value gives the fallback, never a throw.
export function kvJson(db, key, fallback = null) {
  const raw = db.kv(key);
  if (raw === null || raw === undefined) return fallback;
  try { return JSON.parse(raw) ?? fallback; } catch { return fallback; }
}
