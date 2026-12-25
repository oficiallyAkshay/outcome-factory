// The `changes` memory change (src/trial.mjs): the stream carries each ticket whose row moved, with its worked-out facts (lane,
// explain, order, progress), in place of a `board` signal that makes every window read the whole list again.
//
// The engine holds the rows it last sent, one for each ticket, as the full read (GET /api/tickets) gives them. After each change it
// reads the list once (the read is shared with the list pages) and sends a `ticket` message for each row that is not the row it holds:
// the ticket the change touched and each other ticket whose facts it moved. A row the list no longer has sends `board`, so a client
// reads the list again. A client that holds the full read and applies these messages holds the full read.
import { createHash } from 'node:crypto';

const markOf = t => createHash('sha1').update(JSON.stringify(t)).digest('base64'); // short, so the held rows do not keep the whole list as text too

export function heldRows({ rows }) {
  let held = null; // id -> [row, the mark of its JSON as last sent, null until it is worked out]
  return {
    // Start holding the list as it is now: no message, since a client that starts reads the full list itself.
    reset() { held = new Map(rows().map(t => [t.id, [t, null]])); },
    get holding() { return held !== null; },
    stop() { held = null; },
    // How many rows of the list `all` are not as they were last sent: what a client that applied each message has wrong. It trusts no
    // object to be unchanged, as moved() does, so it writes every row to JSON: 0.1 s and more on a board of 6,000 tickets. Give it the
    // list moved() read: a later read may hold a change that no message has carried yet, and that is no fault.
    differences(all = rows()) {
      if (!held) return 0;
      const seen = new Set();
      let n = 0;
      for (const t of all) {
        seen.add(t.id);
        const h = held.get(t.id);
        if (!h) { n++; continue; }
        const j = markOf(t);
        if ((h[1] ??= h[0] === t ? j : markOf(h[0])) !== j) n++;
      }
      for (const id of held.keys()) if (!seen.has(id)) n++;
      return n;
    },
    // The rows that moved since the last call, whether a row left the list, and the list it read.
    moved() {
      const all = rows();
      if (!held) { held = new Map(all.map(t => [t.id, [t, null]])); return { rows: [], gone: false, all }; }
      const out = [], seen = new Set();
      for (const t of all) {
        seen.add(t.id);
        const h = held.get(t.id);
        if (h && h[0] === t) continue; // the same row object: the list memo kept it, so nothing in it moved
        const j = markOf(t), same = h && (h[1] ?? markOf(h[0])) === j;
        held.set(t.id, [t, j]);
        if (!same) out.push(t);
      }
      let gone = false;
      for (const id of [...held.keys()]) if (!seen.has(id)) { held.delete(id); gone = true; }
      return { rows: out, gone, all };
    },
  };
}
