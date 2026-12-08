import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodic } from '../src/intake.mjs';

const H = 3600_000;

test('a paused engine runs no periodic work, and runs it again when resumed', async () => {
  let t = 0, paused = true, learned = 0;
  const due = periodic({ learn: { hours: () => 1, run: () => { learned++; } } }, { paused: () => paused, now: () => t });
  t = 2 * H;
  assert.deepEqual(await due(), []);
  assert.equal(learned, 0);
  paused = false;
  assert.deepEqual(await due(), ['learn']);
  assert.equal(learned, 1);
});

test('a changed interval in the live config takes effect without a restart', async () => {
  let t = 0, hours = 0, runs = 0;
  const due = periodic({ learn: { hours: () => hours, run: () => { runs++; } } }, { now: () => t });
  t = 10 * H;
  await due();
  assert.equal(runs, 0); // off
  hours = 6; // switched on in the config
  await due();
  assert.equal(runs, 1);
  t += 5 * H;
  await due();
  assert.equal(runs, 1);
  hours = 4; // shortened
  await due();
  assert.equal(runs, 2);
});
