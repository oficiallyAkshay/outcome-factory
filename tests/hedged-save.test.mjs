// A save asked of readers that are busy is confirmed within 1 s: the next reader starts after the step, never after the whole wait of the one before.
// Was: each reader got 350 ms in turn, so six busy readers held a save for 2.1 s before the engine was asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hedgedSave } from '../src/hedged-save.mjs';

const keep = setInterval(() => {}, 100); keep.unref = () => keep;
const run = (tries, o = {}) => new Promise(ok => {
  const at = performance.now(), log = { cancelled: [], gaveUp: 0 };
  hedgedSave(tries(log, ms => ok({ ...log, ms: performance.now() - at, at, won: ms })), { stepMs: 200, lastMs: 700, giveUp: () => { log.gaveUp++; ok({ ...log, ms: performance.now() - at }); }, ...o });
});

test('six busy readers and a seventh that answers: the save is confirmed within 1 s', async () => {
  const r = await run((log, done) => [0, 1, 2, 3, 4, 5].map(i => win => { if (i === 2) { const t = setTimeout(() => { win(); done(i); }, 20); return () => clearTimeout(t); } return () => log.cancelled.push(i); }));
  assert.equal(r.won, 2);
  assert.ok(r.ms < 1000, `${r.ms.toFixed(0)} ms`);
  assert.deepEqual(r.cancelled.sort(), [0, 1]);
});

test('every reader silent: the engine is asked at the last wait, under 1 s', async () => {
  const r = await run(() => [0, 1, 2, 3, 4, 5].map(() => () => {}));
  assert.equal(r.gaveUp, 1);
  assert.ok(r.ms >= 650 && r.ms < 1000, `${r.ms.toFixed(0)} ms`);
});

test('every reader fails at once: the engine is asked at once, once', async () => {
  const r = await run(() => [0, 1, 2].map(() => (win, lose) => { setImmediate(lose); }));
  assert.equal(r.gaveUp, 1);
  assert.ok(r.ms < 100);
});

test('a second answer after the first changes nothing', async () => {
  let wins = 0;
  await run((log, done) => [0, 1].map(() => win => { setTimeout(() => { if (win()) { wins++; done(0); } }, 250); }));
  await new Promise(r => setTimeout(r, 400));
  assert.equal(wins, 1);
});
test.after?.(() => clearInterval(keep));
