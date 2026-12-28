// A step write recomputes the hold of the tickets it touches, not of every ticket: on a board ten times the size of the tick-budget
// board, the median tick after one step write stays under twice the median on the small board.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { planHoldBuilds } from '../src/router.mjs';

function board(scale) {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t });
  const tickets = [];
  for (let g = 0; g < 30 * scale; g++) {
    db.upsertTicket({ id: `G-${g}`, source: 'test', title: `outcome ${g}`, job: 'review', intent: 'open', blockers: g % 3 ? [`G-${g - 1}`] : [] });
    for (let k = 0; k < 19; k++) {
      const id = `K-${g}-${k}`;
      db.upsertTicket({ id, source: 'test', title: `ticket ${g}.${k}`, job: 'build', parent: `G-${g}`, outcome: `G-${g}`, intent: 'open', rank: g * 100 + k });
      tickets.push(id);
    }
  }
  const runs = [];
  for (let i = 0; i < 40; i++) { // the open runs stay 40: the tick reads each open run, and this test holds the tickets to ten times
    const ticket = tickets[i * 13 * scale], id = `${ticket}#1`;
    db.startRun({ id, ticket, job: 'build', lane: 'm', ttl: 86_400_000, owner: 'me' });
    db.setStep(id, 'build/wait', 'waiting', { retryAt: t + 86_400_000, until: { kind: 'time', at: t + 86_400_000 } });
    if (i % 2) db.moveRun(id, ['running'], 'waiting');
    runs.push(id);
  }
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 0 }], slots: 0, ttl: 86_400_000, log: () => {},
    runbooks: { build: { id: 'build', steps: [{ id: 'wait', kind: 'wait' }] }, review: { id: 'review', steps: [] } }, code: {} });
  return { db, ctl, runs, advance: ms => { t += ms; } };
}

async function median(scale) {
  const { db, ctl, runs, advance } = board(scale);
  try {
    await ctl.tick();
    const times = [];
    for (let i = 0; i < 15; i++) {
      advance(1000);
      db.setStep(runs[i % runs.length], 'build/wait', 'waiting', { retryAt: 1, until: { kind: 'time', at: 5_000_000_000 + i } }); // one step write
      const s = performance.now();
      await ctl.tick();
      times.push(performance.now() - s);
    }
    return [...times].sort((a, b) => a - b)[7];
  } finally { await ctl.shutdown({ grace: 10 }); }
}

test('the median tick after one step write on a board ten times the size is under twice the small board\'s', async () => {
  // A busy runner stalls one run, never all of them: take the fastest of five runs on each board.
  const fastest = async scale => Math.min(...[await median(scale), await median(scale), await median(scale), await median(scale), await median(scale)]);
  const small = await fastest(1), big = await fastest(10);
  console.log(`tick after a step write: ${small.toFixed(1)} ms at 1x, ${big.toFixed(1)} ms at 10x`);
  // Below 4 ms the figure is timer and runner noise. GitHub's Mac gave 1.4 against 4.3 ms and 2.1 against 8.8 ms: that was no noise but
  // two passes that read every ticket on each tick (the leftover sweep and the stopped-blocker rule); with them fixed it is 0.8 against
  // 0.8 ms here. The whole-plan rebuild this replaces took 54 ms against 865 ms, far above the floor.
  assert.ok(big < 2 * Math.max(small, 4), `${big.toFixed(1)} ms at 10x is not under twice ${small.toFixed(1)} ms at 1x`);
});

test('a step write on one ticket asks the hold of that ticket only', async () => {
  const { db, ctl, runs } = board(2);
  try {
    await ctl.tick();
    const before = planHoldBuilds.n;
    db.setStep(runs[0], 'build/wait', 'waiting', { retryAt: 1, until: { kind: 'time', at: 5_000_000_001 } });
    await ctl.tick();
    const rebuilt = planHoldBuilds.n - before;
    assert.ok(rebuilt <= 5, `${rebuilt} holds rebuilt for one step write`);
  } finally { await ctl.shutdown({ grace: 10 }); }
});
