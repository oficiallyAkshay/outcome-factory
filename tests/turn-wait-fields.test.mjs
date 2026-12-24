// A wait for a turn to open a pull request is a field set beside the words of `explain`: that it is a turn, for which service,
// since when and until when. A wait over 30 minutes is a problem with its cause (the queue or a refusal). It is never a fault.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { explainer, turnWait } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { PR_PACE_WORDS, PR_REFUSAL_WORDS } from '../src/error-kind.mjs';

const MIN = 60_000, T0 = 1_000_000_000_000;
const lanes = [{ id: 'm', catchAll: true, slots: 2 }];

// One run of A-1 meets `message` at its first step and waits `ms` for its next try.
async function held(message, ms) {
  let t = T0;
  const db = open(':memory:', { now: () => t });
  const agent = { name: 'x', finish: async () => {}, async run() { throw Object.assign(new Error(message), { retryAt: t + ms }); } };
  const runbooks = { build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }] } };
  const ctl = createController(db, { lanes, slots: 2, runbooks, adapters: { agent }, code: {}, waits: {}, rules: {}, minFreeGb: 0, disk: () => 1e12, log: () => {} });
  db.upsertTicket({ id: 'A-1', source: 'tracker', title: 'a1', job: 'build', intent: 'open', repo: 'alpha' });
  for (let i = 0; i < 3 && !db.runsIn('waiting').length; i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 20)); }
  assert.equal(db.runsIn('waiting').length, 1);
  return { db, t: () => t };
}

test('a wait for the engine\'s own pace is a turn: service, since, until, and no problem', async () => {
  const h = await held(`${PR_PACE_WORDS}: the next try is at 11:16 UTC.`, 5 * MIN);
  const w = turnWait(h.db, h.db.ticket('A-1'));
  assert.equal(w.turn, true);
  assert.equal(w.service, 'github');
  assert.equal(w.kind, 'pr.new');
  assert.ok(w.since >= T0 && w.until > w.since && w.ms === w.until - w.since);
  assert.equal(w.problem, false);
  assert.equal(w.cause, null);
  assert.match(explainer(h.db, layoutOf(lanes, 2, []))(h.db.ticket('A-1')), /^waits its turn: /, 'today\'s words stay');
});

test('a wait over 30 minutes is a problem and carries its cause: the queue, or a refusal', async () => {
  const q = await held(`${PR_PACE_WORDS}: the next try is at 11:16 UTC.`, 45 * MIN);
  assert.deepEqual([turnWait(q.db, q.db.ticket('A-1')).problem, turnWait(q.db, q.db.ticket('A-1')).cause], [true, 'queue']);
  const r = await held(`${PR_REFUSAL_WORDS} (another run tries first): the next try is at 11:16 UTC.`, 45 * MIN);
  assert.deepEqual([turnWait(r.db, r.db.ticket('A-1')).problem, turnWait(r.db, r.db.ticket('A-1')).cause], [true, 'refusal']);
});

test('a wait for a turn is never a fault or blocked work', async () => {
  for (const words of [PR_PACE_WORDS, PR_REFUSAL_WORDS]) {
    const h = await held(`${words}: the next try is at 11:16 UTC.`, 45 * MIN);
    assert.equal(h.db.ticket('A-1').stage, 'waiting');
    assert.deepEqual(h.db.stoppedIds(), [], 'not stopped');
    assert.equal(h.db.guardReason(), null, 'no machine-wide fault is named');
    assert.deepEqual(h.db.entries('A-1', 'finding'), [], 'no finding names a fault');
  }
});

test('a ticket that waits for no turn has no wait fields', async () => {
  const h = await held('GraphQL: Could not resolve to a Repository', 5 * MIN);
  assert.equal(turnWait(h.db, h.db.ticket('A-1')), null);
});
