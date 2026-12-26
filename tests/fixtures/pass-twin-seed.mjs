// The seed runs of the pass twin, one test for each seed. Each seed has a file of its own (pass-twin.test.mjs, pass-twin-2.test.mjs and
// pass-twin-3.test.mjs): a file has 120 s, and the three together took 111 s on a slow machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { twin, over } from './pass-twin.mjs';

const CHANGES = Number(process.env.OF_TWIN_CHANGES ?? 120);
export const TIMEOUT = 120_000 + CHANGES * 1000;
const say = d => d && `seed ${d.seed}, change ${d.change} (${d.name}): ${d.what}\n  left:  ${d.left}\n  right: ${d.right}`;

export const EVERY = { wrap: db => over(db, () => ({})), cfg: { gates: false } };

export const seedTest = seed => test(`parts that run on a change store the same as parts that always run, seed ${seed}`, { timeout: TIMEOUT }, async () => {
  const { diff, counts } = await twin({ seed, changes: CHANGES, left: EVERY });
  assert.equal(diff, null, say(diff));
  console.log(`twin seed ${seed}: ${CHANGES} changes, ${counts.starts} runs started by the engine, ${counts.resumes} runs taken or resumed, ${counts.questions} questions`);
  // A board on which nothing starts or asks would prove little.
  assert.ok(counts.starts >= CHANGES / 10, `only ${counts.starts} runs were started`);
  assert.ok(counts.questions >= CHANGES / 20, `only ${counts.questions} questions were asked`);
});
