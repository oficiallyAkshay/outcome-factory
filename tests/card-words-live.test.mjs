// The card words of a waiting run follow what is true now: the present holder of the turn, and a write held by the pace with its time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
const turn = async c => { await c.tick(); await c.settle(); };
const setup = async () => {
  const db = open(':memory:', { now: () => 5_000_000 });
  const pr = { state: 'open', conflicting: false, behind: false, checks: { failing: [], pending: ['test'], cancelled: [] }, branch: 'b', head: 'h' };
  const { waits } = builtins({ github: { pr: async () => pr, checks: async () => ({}) } });
  const code = { opened: ({ db, run }) => { db.setPr(run, run.startsWith('A-1') ? 7 : 8); return true; } };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'open', kind: 'code', run: 'opened' }, { id: 'merged', kind: 'wait', until: 'github.pr.merged' }] } };
  const c = createController(db, { lanes, slots: 2, runbooks, code, waits });
  for (const id of ['A-1', 'A-2']) db.upsertTicket({ id, source: 'test', job: 'ship', outcome: id, intent: 'open', repo: 'rr' });
  for (let i = 0; i < 3; i++) await turn(c);
  const run = id => db.runsOf(id).find(r => r.state === 'waiting');
  const why = id => explainer(db, layoutOf(lanes, 2, []))(db.ticket(id));
  return { db, run, why };
};

test('a card names the pull request that holds the turn now, not the one named when the wait began', async () => {
  const { db, run, why } = await setup();
  const a = run('A-1'), b = run('A-2');
  const step = r => db.waitingStep(r.id);
  db.setStep(b.id, step(b).id, 'waiting', { ...step(b).output, said: { on: 'turn', pr: 8 } });
  db.meta('turn:rr', JSON.stringify({ run: a.id, at: 5_000_000 }));
  assert.match(why('A-2'), /waits for pull request 7 to merge first, then pull request 8/);
  db.meta('turn:rr', null); // pull request 7 merged: nothing holds the turn
  assert.match(why('A-2'), /^waits for its turn, then pull request 8 is brought up to date/);
});

test('a write held by the pace says so, with its next time', async () => {
  const { db, run, why } = await setup();
  const a = run('A-1'), s = db.waitingStep(a.id), at = 5_000_000 + 120_000;
  db.setStep(a.id, s.id, 'waiting', { ...s.output, kind: 'transient', error: 'GitHub writes go out at the engine pace, so GitHub does not refuse them: the next try is at 09:23 UTC', until: { kind: 'time', at } });
  assert.match(why('A-1'), /^waits its turn: GitHub writes go out at the engine pace/);
});
});

test('a failed check never reads "waits for checks"; a passed one reads as before', async () => {
  const { db, run, why } = await setup();
  const a = run('A-1'), s = db.waitingStep(a.id);
  db.setStep(a.id, s.id, 'waiting', { ...s.output, said: { on: 'checks', pr: 7 } });
  db.kv(`mlook:sig:${a.id}`, JSON.stringify(['sig1', ['failed']]));
  assert.match(why('A-1'), /a check of pull request 7 failed/);
  assert.doesNotMatch(why('A-1'), /waits for checks/);
  db.kv(`mlook:sig:${a.id}`, JSON.stringify(['sig2', []])); // the check passed on a later read
  assert.match(why('A-1'), /waits for checks on pull request 7/);
});
