// The worked-out Done-when lines of the ticket list, kept from one build of the list to the next (src/api.mjs listLines).
//
// Each change of the board builds the list again, and working out each proof line (its lock, its check-ins, its next check) was the largest
// part of that, though a change touches one or two tickets. So each outcome keeps its lines with what was read to make them: the tickets,
// the stored values and the events. They are worked out again only when one of those moved, when a time they gave comes, or when they are
// KEEP_MS old, so nothing that moves by the clock alone stays old. The reads are recorded as they are made (track), never listed by hand:
// a new read in a proof rule is followed with no change here.
export const LINE_KEEP_MS = 40_000;

// The list's reader (src/proof-schedule.mjs listReads), which also notes each read in `deps()`, the record of the outcome worked out now.
function track(r, deps) {
  const see = id => { if (id != null) deps().tickets.add(id); };
  const value = name => { const v = r.kv(name); deps().values.set(name, v); return v; };
  return {
    ...r,
    ticket: id => { see(id); return r.ticket(id); },
    // A child that comes is a touched ticket with this parent, and one that goes is a touched ticket already seen here (`moved`).
    children: id => { see(id); const kids = r.children(id); kids.forEach(k => see(k.id)); return kids; },
    kv: value,
    kvJson: name => { value(name); return r.kvJson(name); },
    kvPrefixed: prefix => { deps().prefixes.add(prefix); return r.kvPrefixed(prefix); },
    checkIns: (outcome, line, opts) => { see(outcome); return r.checkIns(outcome, line, opts); }, // a check-in is an entry of its outcome
    eventsOf: (ids, since) => { const d = deps(); if (!ids) d.anyEvent = true; else for (const id of ids) d.events.add(id); return r.eventsOf(ids, since); },
    runsOf: id => { see(id); return r.runsOf(id); },
  };
}

export function lineKeep({ keepMs = LINE_KEEP_MS } = {}) {
  let was = null; // { ids, events, prefixes: Map prefix -> text, by: Map outcome -> { deps, value, at, next } }
  return {
    // The lines of each outcome in `lines` (Map id -> its lines) as `work(reader, id, lines)` gives them: { value, next }, `next` the
    // earliest time (ms) the value moves by itself. ids: every ticket of the board. touched: the tickets written since the last call, or null
    // when that is not known, and then nothing is kept. parentOf: a ticket's parent now. events: a mark of the newest event. reads(want):
    // the list's reader for the outcomes in the map `want`. Gives { of: Map id -> value, worked: how many outcomes were worked out }.
    // eventsAfter(mark): the tickets of the events a proof can read that came after the mark (null: not known, so any new event counts).
    build({ lines, ids, touched, parentOf, events, eventsAfter = null, now, reads, work }) {
      const want = new Map(), r = reads(want), by = new Map(), text = new Map();
      const prefixText = p => text.get(p) ?? text.set(p, JSON.stringify([...r.kvPrefixed(p)])).get(p);
      // A ticket that left the board is in no list of written tickets: nothing kept is safe then.
      const kept = touched && was && [...was.ids].every(id => ids.has(id)) ? was : null;
      const moved = new Set(touched ?? []);
      const came = !kept || kept.events === events ? new Set() : eventsAfter?.(kept.events) ?? null;
      for (const id of touched ?? []) { const p = parentOf(id); if (p) moved.add(p); }
      const holds = k => {
        const age = now - k.at;
        if (age < 0 || age >= keepMs || now >= k.next) return false;
        if (came === null ? k.deps.anyEvent || k.deps.events.size : came.size && (k.deps.anyEvent || [...k.deps.events].some(id => came.has(id)))) return false;
        for (const id of k.deps.tickets) if (moved.has(id)) return false;
        for (const p of k.deps.prefixes) if (kept.prefixes.get(p) !== prefixText(p)) return false;
        for (const [name, v] of k.deps.values) if (r.kv(name) !== v) return false;
        return true;
      };
      for (const [id, ls] of lines) { const k = kept?.by.get(id); if (k && !moved.has(id) && holds(k)) by.set(id, k); else want.set(id, ls); }
      let deps = null;
      const reader = track(r, () => deps);
      for (const [id, ls] of want) {
        deps = { tickets: new Set([id]), values: new Map(), prefixes: new Set(), events: new Set(), anyEvent: false };
        const { value, next = Infinity } = work(reader, id, ls);
        by.set(id, { deps, value, at: now, next });
      }
      const asked = [...lines.keys()].map(id => [id, by.get(id).value]);
      // An outcome not asked for now stays kept while it holds: the next call may ask for it, and `touched` tells only of the writes since this one.
      if (kept) for (const [id, k] of kept.by) if (!by.has(id) && !moved.has(id) && holds(k)) by.set(id, k);
      for (const k of by.values()) for (const p of k.deps.prefixes) prefixText(p);
      was = { ids, events, prefixes: text, by };
      return { of: new Map(asked), worked: want.size };
    },
  };
}
