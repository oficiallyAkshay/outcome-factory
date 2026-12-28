// Two boards, the same changes, the same ticks: all that is stored and asked of the adapters must be equal (tests/fixtures/pass-twin.mjs).
// The left side runs every part on every pass and reads copies; the right side is the engine as it ships. Longer runs, by hand:
// OF_TWIN_CHANGES=20000 OF_TWIN_SEED=7 npm test -- tests/pass-twin.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twin, over } from './fixtures/pass-twin.mjs';
import { seedTest, EVERY, TIMEOUT } from './fixtures/pass-twin-seed.mjs';

seedTest(Number(process.env.OF_TWIN_SEED ?? 1)); // seeds 2 and 3: pass-twin-2.test.mjs and pass-twin-3.test.mjs

// A fault planted in the right side's engine must show. Each is made fresh, as it keeps state.
const FAULTS = {
  // The engine's first write of a started ticket's lane is lost.
  'a dropped write': () => db => {
    let dropped = false;
    return over(db, h => ({ upsertTicket: (t, o) => (!dropped && t.lane ? (dropped = true, h.ticket(t.id)) : h.upsertTicket(t, o)) }));
  },
  // The engine reads the order of the outcomes the other way round.
  'a changed start order': () => db => over(db, h => ({ outcomes: () => h.outcomes().map(o => ({ ...o, order: -o.order })) })),
  // A question the engine asks is stored one write of the engine later.
  'a late question': () => db => {
    let kept = null;
    return over(db, h => ({
      addEntry: e => { if (e.kind === 'question' && !kept) { kept = e; return true; } return h.addEntry(e); },
      setGuardReason: r => { h.setGuardReason(r); if (kept && kept !== 'done') { db.addEntry(kept); kept = 'done'; } },
    }));
  },
};

const SEED = {}; // seed 1 shows each fault; under the one placement rule seed 4 asks no question the fault can delay
for (const [name, wrap] of Object.entries(FAULTS)) test(`the harness finds ${name}`, { timeout: TIMEOUT }, async () => {
  const { diff } = await twin({ seed: SEED[name] ?? 1, changes: 300, left: EVERY, right: { wrap: wrap() } });
  assert.notEqual(diff, null, `${name} was not found`);
  console.log(`twin, ${name}: found at change ${diff.change} (${diff.name}) in ${diff.what}`);
});
