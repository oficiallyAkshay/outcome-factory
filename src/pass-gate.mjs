// Gates for the parts of a pass that start, stop and ask nothing a run waits on: such a part runs when a table it reads was written
// since its last run, and every FULL_MS all of them run (the full check), which catches what a change of a table cannot show, such as
// the clock. The engine sets its timer no later than FULL_MS (bin/of.mjs), so the full check comes on a quiet board too.
export const FULL_MS = 40_000;
export function passGate(db, { off = false, log = () => {} } = {}) {
  const kept = new Map(); // part -> the token of its tables when it last ran
  let at = -Infinity, full = true, checked = false;
  return {
    // Start of a pass. `force` makes it a full check: after new settings or a pause. A clock that went back does too.
    begin(now, force) {
      const due = now - at >= FULL_MS;
      full = off || force || now < at || due;
      checked = due && !off && !force; // only a full check by the clock can show a missed change: settings change what a part writes
      if (full) at = now;
      return full;
    },
    wasFull: () => full,
    // Runs `part` when a named table was written since the run before, on the full check, or when `changed` says so. No table: the
    // full check only. The token is taken before the run, so a part that wrote one of its tables runs again. A part that throws is
    // not kept, so it runs on the next pass.
    async run(name, tables, part, changed = false) {
      const token = tables.length ? db.viewMemo(`gate:${name}`, tables, () => ({})) : null;
      const same = kept.has(name) && kept.get(name) === token;
      if (!full && !changed && same) return;
      // The count of what a gate missed: on the full check, a part whose tables stood still has nothing to write.
      const before = checked && same && !changed && token ? db.writes() : null;
      kept.delete(name);
      await part();
      kept.set(name, token);
      if (before !== null && db.writes() !== before) log(`pass gate: ${name} missed a change`);
    },
  };
}
