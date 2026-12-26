// A tracker read whose answer never comes does not hold the loop: the pass goes on, and after a while a new read is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { pullAndTick, trackerHealth } from '../src/intake.mjs';

test('a tracker read that never answers holds no pass, and is given up and made again', async t => {
  const alive = setInterval(() => {}, 1000); // the waits of the loop keep no process open
  t.after(() => clearInterval(alive));
  const db = open(':memory:'), answers = [];
  let ticks = 0;
  const pull = () => new Promise(done => answers.push(done));
  const b = { cfg: {}, db, adapters: { tracker: { name: 'fake', pull } }, ctl: { tick: async () => ++ticks } };
  const said = [], opts = { warn: m => said.push(m), waitMs: 20, lostMs: 4000 }, nap = ms => new Promise(r => setTimeout(r, ms));
  await pullAndTick(b, opts); // the first read of this engine waits 3 s
  await pullAndTick(b, opts);
  assert.equal(ticks, 2, 'each pass ran with the read still open');
  assert.equal(answers.length, 1, 'an open read is never made twice');
  await nap(1500);
  assert.match(said.join('\n'), /tracker pull failed: the read did not finish/);
  assert.equal(trackerHealth(db).pull.failures, 1);
  let kept = 0;
  const answer = n => { answers[n](Object.assign([], { commit: () => { kept++; } })); return nap(10); };
  await answer(0);
  assert.equal(kept, 0, 'what the failed read brings late is dropped');
  b.cfg.pullBackoffSeconds = 0.001;
  await nap(20);
  await pullAndTick(b, opts);
  assert.equal(answers.length, 2, 'the read is made again');
  await answer(1);
  assert.equal(kept, 1, 'the new read is stored');
  assert.equal(trackerHealth(db).pull.error, null);
});
