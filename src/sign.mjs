// The stop sign walk. A leaf: it imports nothing, so the tracker adapter can ask it too.
// A stop sign is an outcome in the tracker's Backlog (its `signed` mark). It holds the outcome, every ticket under it, and every card
// reached after it along the links: a ticket is held when it is signed, when what is above it is held, when it waits on a held
// ticket, or when it is an outcome a ticket under which waits on a held ticket outside it (the whole card comes after the sign).
// A link is followed whatever the stage of the ticket it names, so a Done ticket inside or after a signed outcome still holds what
// follows. Returns the id of the signed outcome, or null. get: id -> ticket; kids: id -> its children; memo: shared by one pass.
export function signOf(t, get, kids, memo = new Map()) {
  const walk = x => {
    if (!x) return null;
    if (memo.has(x.id)) return memo.get(x.id);
    memo.set(x.id, null); // a loop of links adds no sign
    let found = x.signed ? x.id : (x.parent ? walk(get(x.parent)) : null);
    for (const b of found ? [] : x.blockers ?? []) if ((found = walk(get(b)))) break;
    if (!found) {
      const inside = new Set([x.id]), all = [x];
      for (let i = 0; i < all.length; i++) for (const k of kids(all[i].id)) if (!inside.has(k.id)) { inside.add(k.id); all.push(k); }
      for (const k of all.slice(1)) {
        for (const b of k.blockers ?? []) if (!inside.has(b) && (found = walk(get(b)))) break;
        if (found) break;
      }
    }
    memo.set(x.id, found);
    return found;
  };
  return walk(t);
}
