import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { typeOfPage } from '../src/pages.mjs';

test('a file type is read without regard to case, from one table', () => {
  assert.equal(typeOfPage('logo.PNG'), 'image/png');
  assert.equal(typeOfPage('a/font.WOFF2'), 'font/woff2');
  assert.equal(typeOfPage('doc.Pdf'), 'application/pdf');
  assert.equal(typeOfPage('blob.xyz'), 'application/octet-stream');
});

test('only src/pages.mjs holds a TYPES table', () => {
  const holders = readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs')
    && /^\s*(export )?const TYPES = \{/m.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')));
  assert.deepEqual(holders, ['pages.mjs']);
});
