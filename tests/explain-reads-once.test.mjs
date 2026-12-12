// The ticket list explains every ticket with one explainer. Each reason must read the board once, not walk the stop-sign
// links and query each ticket's children again: on a full board that per-ticket walk kept the engine too busy to finish its
// tick, so it stopped reading the tracker and started no work (owner's board, 2026-12-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

test('explain-reads-once: explaining a whole list reads each ticket\'s children a bounded number of times', () => {
  let t = 1000; const db = open(':memory:', { now: () => ++t });
  const N = 40;
  for (let g = 0; g < N; g++) {
    db.upsertTicket({ id: `G-${g}`, source: 'test', job: 'review', intent: 'open', blockers: g ? [`G-${g - 1}`] : [] });
    for (let k = 0; k < 3; k++) db.upsertTicket({ id: `K-${g}-${k}`, source: 'test', job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open' });
  }
  let calls = 0; const children = db.children.bind(db); db.children = id => (calls++, children(id));
  const why = explainer(db, layoutOf([{ id: 'all', catchAll: true, slots: 1 }], 1, []));
  const all = db.tickets();
  const reasons = all.map(x => why(x));
  assert.ok(reasons.every(r => typeof r === 'string' && r.length), 'every ticket gets a reason');
  assert.ok(calls <= all.length, `children read ${calls} times for ${all.length} tickets`);
});
