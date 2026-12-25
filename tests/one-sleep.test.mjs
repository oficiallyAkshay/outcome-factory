import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep, HOUR, DAY, MINUTE } from '../src/time.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = dir => readdirSync(join(root, dir)).flatMap(n => {
  const p = join(dir, n);
  return statSync(join(root, p)).isDirectory() ? files(p) : /\.mjs$/.test(n) ? [p] : [];
});
// A promise that only waits: `new Promise(r => setTimeout(r, ms))`, or the same with a handle kept in a block.
const OWN_SLEEP = /new Promise\(\s*\(?(\w+)\)?\s*=>\s*(?:\{\s*)?(?:[\w.]+\s*=\s*)?setTimeout\(\s*\1\s*,/;

test('only src/time.mjs writes a promise sleep', () => {
  const found = ['src', 'bin', 'adapters'].flatMap(files).filter(f => OWN_SLEEP.test(readFileSync(join(root, f), 'utf8')));
  assert.deepEqual(found, ['src/time.mjs']);
});

test('the sleep pattern catches a second copy', () => {
  assert.ok(OWN_SLEEP.test('const nap = ms => new Promise(r => setTimeout(r, ms));'));
  assert.ok(OWN_SLEEP.test('await new Promise(ok => { timer = setTimeout(ok, 5); })'));
  assert.ok(!OWN_SLEEP.test('await sleep(5)'));
});

test('sleep waits and the constants agree', async () => {
  const t0 = Date.now();
  await sleep(20);
  assert.ok(Date.now() - t0 >= 15);
  sleep(1e9, { unref: true }).stop();
  assert.deepEqual([MINUTE, HOUR, DAY], [60_000, 3_600_000, 86_400_000]);
});
