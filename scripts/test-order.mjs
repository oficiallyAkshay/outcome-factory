// The test run in a shuffled order, to show a test that only passes after another: npm run --silent test:order.
// OF_TEST_SEED=<number> repeats an order; the seed is printed on stderr, so a failing order can be run again.
// Same files and same runner as npm test, never the cache of a pass (a shuffled order is a new run).
import { pathToFileURL } from 'node:url';
import { allTests, runTests } from './test.mjs';

// A small seeded generator (mulberry32): the same seed gives the same order on every machine.
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The files in a seeded random order (Fisher-Yates); the list given is never changed.
export function shuffle(files, seed) {
  const out = [...files], next = random(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export const seedOf = (env = process.env) => (Number.isInteger(Number(env.OF_TEST_SEED)) && env.OF_TEST_SEED !== undefined && env.OF_TEST_SEED !== '' ? Number(env.OF_TEST_SEED) : Math.floor(Math.random() * 2 ** 32));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const seed = seedOf();
  console.error(`test:order seed ${seed} (OF_TEST_SEED=${seed} repeats this order)`);
  const named = process.argv.slice(2).filter(a => !a.startsWith('--'));
  process.env.OF_TEST_AGAIN = '1';
  process.exit(await runTests(shuffle(named.length ? named : allTests(), seed)));
}
