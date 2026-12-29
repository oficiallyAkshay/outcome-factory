import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reEscape } from '../src/text.mjs';

test('reEscape makes a string match itself in a regular expression', () => {
  const s = 'a.b*c+d?e^f${g}(h)|i[j]k\\l';
  assert.ok(new RegExp(`^${reEscape(s)}$`).test(s));
  assert.equal(new RegExp(reEscape('a.b')).test('axb'), false);
  assert.equal(reEscape(12.5), '12\\.5');
});

test('the regular-expression escape is written once under src', () => {
  const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const copies = readdirSync(src).filter(f => f.endsWith('.mjs') && readFileSync(join(src, f), 'utf8').includes('[.*+?^${}()|[\\]\\\\]'));
  assert.deepEqual(copies, ['text.mjs']);
});
