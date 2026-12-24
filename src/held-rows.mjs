// The `changes` memory change (src/trial.mjs): the stream carries each ticket whose row moved, with its worked-out facts (lane,
// explain, order, progress), in place of a `board` signal that makes every window read the whole list again.
//
// The engine holds the rows it last sent, one for each ticket, as the full read (GET /api/tickets) gives them. After each change it
// reads the list once (the read is shared with the list pages) and sends a `ticket` message for each row that is not the row it holds:
// the ticket the change touched and each other ticket whose facts it moved. A row the list no longer has sends `board`, so a client
// reads the list again. A client that holds the full read and applies these messages holds the full read.
export function heldRows({ rows }) {
  let held = null; // id -> [row, its JSON], the rows as last sent
  let client = null; // id -> row: what a client that applies each message to the full read it started with holds
  return {
    // Start holding the list as it is now: no message, since a client that starts reads the full list itself.
    reset() { const all = rows(); held = new Map(all.map(t => [t.id, [t, null]])); client = new Map(all.map(t => [t.id, t])); },
    get holding() { return held !== null; },
    stop() { held = null; client = null; },
    // How many tickets the client's state and a full read of the list now differ by. A row the list no longer has, or has and the
    // client lacks or holds in another form, counts once.
    differences() {
      if (!client) return 0;
      const all = rows(), ids = new Set(all.map(t => t.id));
      let n = [...client.keys()].filter(id => !ids.has(id)).length;
      for (const t of all) { const c = client.get(t.id); if (c !== t && JSON.stringify(c) !== JSON.stringify(t)) n++; }
      return n;
    },
    // The rows that moved since the last call, and whether a row left the list.
    moved() {
      if (!held) { this.reset(); return { rows: [], gone: false }; }
      if (!client) client = new Map([...held].map(([id, h]) => [id, h[0]]));
      const out = [], seen = new Set();
      for (const t of rows()) {
        seen.add(t.id);
        const h = held.get(t.id);
        if (h && h[0] === t) continue; // the same row object: the list memo kept it, so nothing in it moved
        const j = JSON.stringify(t);
        if (h && (h[1] ?? JSON.stringify(h[0])) === j) { held.set(t.id, [t, j]); continue; }
        held.set(t.id, [t, j]);
        out.push(t);
      }
      let gone = false;
      for (const id of [...held.keys()]) if (!seen.has(id)) { held.delete(id); gone = true; }
      for (const t of out) client.set(t.id, t);
      if (gone) client = new Map(rows().map(t => [t.id, t])); // a `board` signal follows: the client reads the list again
      return { rows: out, gone };
    },
  };
}
