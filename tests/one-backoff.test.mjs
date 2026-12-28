import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backoff } from '../src/until.mjs';

const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(d, e.name)) : /\.mjs$/.test(e.name) ? [join(d, e.name)] : []));

test('no module but src/until.mjs doubles a wait with * 2 **', () => {
  const hits = [];
  for (const dir of ['src', 'bin', 'adapters']) for (const f of walk(fileURLToPath(new URL(`../${dir}`, import.meta.url)))) {
    if (f.endsWith('src/until.mjs')) continue;
    readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (/\*\s*2\s*\*\*(?!\s*(20|30)\b)/.test(l)) hits.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(hits, []);
});

test('backoff doubles from base and stops at the cap', () => {
  assert.deepEqual([1, 2, 3, 9].map(n => backoff(n, 10, 100)), [10, 20, 40, 100]);
});

