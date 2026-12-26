// A run that failed its steps and was then withdrawn (a fix, a move) gets a whole save record after the stop (src/controller.mjs sweep, saveAfterStops).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { unsavedStops } from '../src/stops-unsaved.mjs';

const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const whole = (db, run) => db.entries('A-1', 'saved').filter(e => e.body.run === run && e.body.whole === true);

for (const [by, path] of [['fix', 'waiting'], ['moved', 'waiting']]) {
  for (const sweptPast of [false, true]) {
    test(`a run whose step failed 4 times, withdrawn by ${by} from ${path}, gets a whole save (swept_at ${sweptPast ? 'past' : 'before'} it)`, async () => {
      let t = 1000, jump = 0;
      const db = open(':memory:', { now: () => ++t + jump });
      db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
      const run = 'A-1#1';
      db.startRun({ id: run, ticket: 'A-1', job: 'build' });
      for (let i = 0; i < 4; i++) db.setStep(run, 's', 'failed', { failure: { error: 'x', kind: null, class: null } });
      if (path === 'waiting') db.moveRun(run, ['running'], 'waiting');
      const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 0 }], slots: 1, runbooks, code: {}, log: () => {}, adapters: { agent: { finish: async () => null, save: async () => null } } });
      await ctl.tick(); await ctl.settle(); // the sweep has looked once before the withdrawal
      jump += 120_000; // the once-a-minute pass is due again
      db.moveRun(run, [path], 'cancelled', { reason: 'withdrawn', by });
      if (sweptPast) db.meta('swept_at', db.now() + 1000);
      assert.equal(unsavedStops(db), 1, 'the stop has no whole save yet');
      await ctl.tick(); await ctl.settle();
      const cut = db.entries('A-1', 'stopped').filter(e => e.body.run === run).at(-1);
      assert.ok(cut, 'a stop is written');
      assert.ok(whole(db, run).some(e => e.at >= cut.at), 'a whole save follows the stop');
      assert.equal(unsavedStops(db), 0);
    });
  }
}

test('a run cut twice (a step failure, then a fix) with no save between has every stop covered by a whole save', async () => {
  let t = 1000, jump = 0;
  const db = open(':memory:', { now: () => ++t + jump });
  db.upsertTicket({ id: 'A-1', source: 'test', job: 'build', intent: 'open', repo: 'x' });
  const run = 'A-1#1';
  db.startRun({ id: run, ticket: 'A-1', job: 'build' });
  db.cutRun(run, 'step-limit');
  db.setStep(run, 's', 'failed', { failure: { error: 'x', kind: null, class: null } });
  db.moveRun(run, ['running'], 'waiting');
  db.moveRun(run, ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'fix' });
  assert.equal(db.entries('A-1', 'stopped').length, 2, 'two stops');
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 0 }], slots: 1, runbooks, code: {}, log: () => {}, adapters: { agent: { finish: async () => null, save: async () => null } } });
  for (let i = 0; i < 3; i++) { jump += 120_000; await ctl.tick(); await ctl.settle(); }
  assert.ok(whole(db, run).length >= 1);
  assert.equal(unsavedStops(db), 0, 'no stop is left with no whole save after it');
});
