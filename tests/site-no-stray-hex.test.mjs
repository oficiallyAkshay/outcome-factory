// The published site writes no six-digit hex colour by hand: each colour is a token in site/tokens.css (styles, pages) or
// site/tokens.mjs (scripts that cannot read page variables). favicon.svg is a standalone image and keeps its own copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLOURS } from '../site/tokens.mjs';

const root = fileURLToPath(new URL('../site/', import.meta.url));
const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const rel = (p) => p.slice(root.length);
const HEX = /#[0-9a-f]{6}(?![0-9a-z])/gi;
const TOKEN_FILES = new Set(['tokens.css', 'tokens.mjs']);
const files = walk(root).filter((p) => /\.(css|js|mjs|html)$/.test(p));
const tokensCss = readFileSync(join(root, 'tokens.css'), 'utf8');

test('no six-digit hex colour outside the two token files', () => {
  const hits = files.filter((p) => !TOKEN_FILES.has(rel(p))).flatMap((p) => {
    const found = readFileSync(p, 'utf8').match(HEX);
    return found ? [`${rel(p)}: ${found.length} (${found[0]})`] : [];
  });
  assert.deepEqual(hits, []);
});

test('the scan sees a planted hex colour', () => {
  assert.ok('a{color:#A1b2C3}'.match(HEX));
  assert.ok(!'a{color:#abc;id:#abcdefg}'.match(HEX));
});

test('each colour token in tokens.css has its own value', () => {
  const values = [...tokensCss.matchAll(/--of-[\w-]+:\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => m[1].toLowerCase());
  assert.ok(values.length > 100);
  assert.equal(new Set(values).size, values.length, 'two tokens hold one colour');
});

test('tokens.mjs holds only colours that tokens.css names with the same value', () => {
  for (const [name, value] of Object.entries(COLOURS)) {
    assert.equal(value, `#${name}`);
    assert.match(tokensCss, new RegExp(`--of-[\\w-]+:\\s*${value}\\s*;`, 'i'), `${value} is a token`);
  }
});

test('every ofc() colour a script asks for is a token', () => {
  const asked = new Set();
  for (const p of files) for (const m of readFileSync(p, 'utf8').matchAll(/\bofc\('([0-9a-f]{6})'\)/g)) asked.add(m[1]);
  assert.ok(asked.size > 50);
  for (const h of asked) assert.match(tokensCss, new RegExp(`--of-[\\w-]+:\\s*#${h}\\s*;`), `${h} is a token`);
});
