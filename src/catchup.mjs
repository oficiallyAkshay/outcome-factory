// The catch-up answer: for tickets and for runs, the newest change number, the row count and a fingerprint of the rows. A client that
// holds the same three has the same rows as a full read and reads nothing more. The engine keeps each fingerprint as rows move: a row's
// hash is added in and its old hash taken out, so an answer reads only the rows after the last change number it applied and builds no list.
// A row changed behind the engine's back (a write straight to the database) still moves its change number, so the next answer sees it.
import { createHash } from 'node:crypto';

const MASK = (1n << 64n) - 1n;
const hashOf = row => BigInt('0x' + createHash('sha1').update(JSON.stringify(row)).digest('hex').slice(0, 16));

function track(db, table) {
  let last = -1, sum = 0n, hashes = new Map();
  const count = () => db.raw.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const rebuild = () => {
    hashes = new Map(); sum = 0n;
    for (const r of db.raw.prepare(`SELECT * FROM ${table}`).all()) { const h = hashOf(r); hashes.set(r.id, h); sum = (sum + h) & MASK; }
    last = db.topChange(table);
  };
  return () => {
    const top = db.topChange(table);
    if (last < 0 || top < last) rebuild();
    else if (top > last) {
      for (const r of db.changesAfter(table, last)) {
        const h = hashOf(r), old = hashes.get(r.id);
        if (old !== undefined) sum = (sum - old) & MASK;
        hashes.set(r.id, h); sum = (sum + h) & MASK;
      }
      last = top;
    }
    const n = count();
    if (n !== hashes.size) rebuild(); // a row went away: the sum no longer holds it
    return { change: last, count: hashes.size, fingerprint: sum.toString(16).padStart(16, '0') };
  };
}

export function createCatchup(db) {
  const tickets = track(db, 'tickets'), runs = track(db, 'runs');
  return () => ({ change: Number(db.meta('change') ?? 0), tickets: tickets(), runs: runs() });
}
