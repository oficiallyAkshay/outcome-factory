// Facts of a repository that change rarely, kept in the database with the time they were read, so an engine that starts again (a new
// sign-in, whose first read of each address GitHub charges in full) does not ask for all of them again. The reader names the oldest
// age it takes. A fact that decides a merge is never taken from here: the merge reads it (adapters/github.mjs merge).
// A leaf: with no database the facts live in memory, as long as the object does.
export const FACT_DAY = 86_400_000;
const HEAD = 'ghfact:';

export function keptFacts(db, { now = Date.now } = {}) {
  const memory = new Map(), keyOf = (repo, name) => `${HEAD}${String(repo ?? '').toLowerCase()}:${name}`;
  const load = key => { if (!db?.kv) return memory.get(key) ?? null; try { return db.kv(key); } catch { return null; } };
  return {
    // { at, value }, or null when there is none as young as maxAge.
    get(repo, name, maxAge = Infinity) {
      let f = null;
      try { f = JSON.parse(load(keyOf(repo, name)) ?? 'null'); } catch { /* no fact */ }
      return f && typeof f.at === 'number' && now() - f.at < maxAge ? f : null;
    },
    set(repo, name, value) {
      const key = keyOf(repo, name), text = JSON.stringify({ at: now(), value });
      try { if (db?.kv) db.kv(key, text); else memory.set(key, text); } catch { /* not kept: it is read again */ }
      return value;
    },
    drop(repo, name) { const key = keyOf(repo, name); memory.delete(key); try { db?.kvDelete?.(key); } catch { /* it goes at its age */ } },
  };
}
